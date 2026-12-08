import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { getWorkspaceContext, accessibleUserIds } from '@/lib/auth/team-access';

export const dynamic = 'force-dynamic';

/**
 * GET /api/reports/[id]/download
 * Download a specific report PDF
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const supabase = await createClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Own reports, plus teammates' for the Owner and members who can see all
    // team clients. Exports can be switched off per member.
    const ctx = await getWorkspaceContext(user.id);
    if (!ctx.permissions.export_reports) {
      return NextResponse.json(
        { error: 'Report downloads are turned off for your account. Ask your workspace owner to enable them.' },
        { status: 403 }
      );
    }
    const admin = createAdminClient();
    const { data: report, error: fetchError } = await admin
      .from('report_history')
      .select('*')
      .eq('id', id)
      .in('user_id', accessibleUserIds(ctx, 'view'))
      .single();

    if (fetchError || !report) {
      return NextResponse.json({ error: 'Report not found' }, { status: 404 });
    }

    // Download from storage. Admin client: authorization is done above, and
    // storage RLS only lets a user read files under their own folder.
    const { data: fileData, error: downloadError } = await admin.storage
      .from('reports')
      .download(report.file_path);

    if (downloadError || !fileData) {
      console.error('Storage download error:', downloadError);
      return NextResponse.json({ error: 'Failed to download report' }, { status: 500 });
    }

    // Convert blob to buffer
    const buffer = Buffer.from(await fileData.arrayBuffer());

    // Return PDF
    return new NextResponse(buffer, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${report.file_name}"`,
        'Content-Length': buffer.length.toString(),
      },
    });
  } catch (error) {
    console.error('Download error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
