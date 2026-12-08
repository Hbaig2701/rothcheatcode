import { NextRequest, NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: NextRequest) {
  const { inviteId, password, firstName, lastName } = await request.json();

  if (!inviteId) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  // Who (if anyone) is signed in. An EXISTING account can only join a team
  // while signed in as itself — this endpoint used to overwrite the password
  // of whatever account matched the invite email, so anyone holding the link
  // (the Owner can copy it from Settings → Team) could take over that account.
  const sessionClient = await createClient();
  const { data: { user: sessionUser } } = await sessionClient.auth.getUser();

  const passwordProblem = (pw: unknown): string | null => {
    if (typeof pw !== "string" || !pw) return "Missing required fields";
    if (pw.length < 8) return "Password must be at least 8 characters";
    if (!/[0-9]/.test(pw)) return "Password must contain at least 1 number";
    if (!/[!@#$%^&*(),.?":{}|<>]/.test(pw)) return "Password must contain at least 1 special character";
    return null;
  };

  const admin = createAdminClient();

  // Verify invite exists and is pending
  const { data: invite, error: inviteError } = await admin
    .from("team_members")
    .select("*")
    .eq("id", inviteId)
    .eq("status", "pending")
    .single();

  if (inviteError || !invite) {
    return NextResponse.json(
      { error: "Invalid or expired invite" },
      { status: 404 }
    );
  }

  // Check invite TTL (30 days)
  const INVITE_TTL_DAYS = 30;
  const invitedAt = new Date(invite.invited_at);
  const expiresAt = new Date(invitedAt.getTime() + INVITE_TTL_DAYS * 86400000);
  if (new Date() > expiresAt) {
    return NextResponse.json(
      { error: "This invite has expired. Please ask the team owner to send a new one." },
      { status: 410 }
    );
  }

  try {
    // Existing account for the invite email? profiles first, then auth users
    // (paged until empty — the API can cap perPage).
    let existingUser: { id: string; last_sign_in_at: string | null; created_at: string | null } | null = null;
    const { data: existingProfile } = await admin
      .from("profiles")
      .select("id")
      .ilike("email", invite.email)
      .maybeSingle();
    if (existingProfile) {
      const { data } = await admin.auth.admin.getUserById(existingProfile.id);
      existingUser = { id: existingProfile.id, last_sign_in_at: data.user?.last_sign_in_at ?? null, created_at: data.user?.created_at ?? null };
    } else {
      for (let page = 1; page < 100 && !existingUser; page++) {
        const { data } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (!data?.users?.length) break;
        const hit = data.users.find((u) => u.email?.toLowerCase() === invite.email.toLowerCase());
        if (hit) existingUser = { id: hit.id, last_sign_in_at: hit.last_sign_in_at ?? null, created_at: hit.created_at ?? null };
      }
    }

    const signedInAsInvitee = !!existingUser && sessionUser?.id === existingUser.id;
    if (existingUser && existingUser.last_sign_in_at && !signedInAsInvitee) {
      return NextResponse.json(
        {
          error: `${invite.email} already has a Retirement Expert account. Sign in to it first, then open this invite link again to join the team.`,
          requiresLogin: true,
        },
        { status: 409 },
      );
    }
    // Password: optional only for an ESTABLISHED account signed in as itself.
    // inviteUserByEmail creates the account with no password and the email
    // link signs them in — an account created by this invite must choose one
    // here or it can never sign in again.
    const createdByInvite =
      !!existingUser?.created_at && new Date(existingUser.created_at).getTime() >= invitedAt.getTime() - 60_000;
    const settingPassword =
      !signedInAsInvitee || createdByInvite || (typeof password === "string" && password.length > 0);
    if (settingPassword) {
      const problem = passwordProblem(password);
      if (problem) return NextResponse.json({ error: problem }, { status: 400 });
    }

    // Someone who already runs a team with active members can't also join
    // another (the two workspaces would tangle).
    if (existingUser) {
      const { count: ownMembers } = await admin
        .from("team_members")
        .select("id", { count: "exact", head: true })
        .eq("team_owner_id", existingUser.id)
        .eq("status", "active");
      if ((ownMembers ?? 0) > 0) {
        return NextResponse.json(
          { error: "This account owns a team with active members, so it can't join another team. Remove your team members first." },
          { status: 409 },
        );
      }
    }

    let userId: string;

    if (existingUser) {
      userId = existingUser.id;

      // Bug 6 fix: Check if user is deactivated before allowing invite acceptance
      const { data: memberProfile } = await admin
        .from("profiles")
        .select("is_active")
        .eq("id", userId)
        .single();
      if (memberProfile?.is_active === false) {
        return NextResponse.json(
          { error: "This account has been deactivated" },
          { status: 403 }
        );
      }
      // Set only for an account that has never signed in, or by the invitee
      // themselves while signed in. Never for someone else's account.
      if (settingPassword) {
        await admin.auth.admin.updateUserById(userId, {
          password,
          email_confirm: true,
        });
      }
    } else {
      // Create new user
      const { data: newUser, error: createError } =
        await admin.auth.admin.createUser({
          email: invite.email,
          password,
          email_confirm: true,
        });

      if (createError) throw createError;
      userId = newUser.user.id;
    }

    // Leaving any other team: an old "active" row would keep this person's
    // clients visible to their previous Owner.
    await admin
      .from("team_members")
      .update({ status: "removed" })
      .eq("member_user_id", userId)
      .eq("status", "active")
      .neq("id", inviteId);

    // Update invite to accepted
    const { error: updateInviteError } = await admin
      .from("team_members")
      .update({
        member_user_id: userId,
        status: "active",
        accepted_at: new Date().toISOString(),
      })
      .eq("id", inviteId);

    if (updateInviteError) {
      console.error("Failed to update invite:", updateInviteError);
      throw new Error("Failed to update invite status");
    }

    // Ensure profile exists and set team_owner_id
    // Try update first, then insert if profile doesn't exist yet
    const { data: updatedProfile } = await admin
      .from("profiles")
      .update({
        team_owner_id: invite.team_owner_id,
      })
      .eq("id", userId)
      .select("id, team_owner_id")
      .single();

    if (!updatedProfile) {
      // Profile doesn't exist yet (trigger may not have fired), create it
      const { error: insertError } = await admin.from("profiles").insert({
        id: userId,
        email: invite.email,
        team_owner_id: invite.team_owner_id,
        role: "advisor",
        is_active: true,
      });

      if (insertError) {
        // Duplicate key = trigger just fired, retry update
        if (insertError.code === "23505") {
          await admin
            .from("profiles")
            .update({ team_owner_id: invite.team_owner_id })
            .eq("id", userId);
        } else {
          console.error("Failed to create profile:", insertError);
          throw new Error("Failed to set up team member profile");
        }
      }
    }

    // Verify team_owner_id was actually set
    const { data: verifiedProfile } = await admin
      .from("profiles")
      .select("team_owner_id")
      .eq("id", userId)
      .single();

    if (!verifiedProfile?.team_owner_id) {
      console.error("team_owner_id verification failed for user:", userId);
      // Last resort: force it
      await admin
        .from("profiles")
        .update({ team_owner_id: invite.team_owner_id })
        .eq("id", userId);
    }

    // Save first/last name to user_settings if provided
    if (firstName || lastName) {
      const { data: existingSettings } = await admin
        .from("user_settings")
        .select("id")
        .eq("user_id", userId)
        .single();

      if (existingSettings) {
        await admin
          .from("user_settings")
          .update({
            first_name: firstName || null,
            last_name: lastName || null,
          })
          .eq("user_id", userId);
      } else {
        await admin.from("user_settings").insert({
          user_id: userId,
          first_name: firstName || null,
          last_name: lastName || null,
        });
      }
    }

    return NextResponse.json({ success: true, email: invite.email });
  } catch (error) {
    console.error("Accept invite error:", error);
    return NextResponse.json(
      { error: "Failed to accept invite" },
      { status: 500 }
    );
  }
}
