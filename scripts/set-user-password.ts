/**
 * Set a user's password from the terminal. The password is typed at a hidden
 * prompt — it never appears on screen, in shell history, or in a file.
 *
 * Usage: npx tsx scripts/set-user-password.ts <email> [<email> ...]
 *        (one password is applied to every email listed)
 */
import { createClient } from '@supabase/supabase-js';
import { config } from 'dotenv';
import { resolve } from 'path';

config({ path: resolve(process.cwd(), '.env.local') });
const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local');
  process.exit(1);
}
const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });

const emails = process.argv.slice(2).map((e) => e.toLowerCase());
if (emails.length === 0) {
  console.error('Usage: npx tsx scripts/set-user-password.ts <email> [<email> ...]');
  process.exit(1);
}

// Input left over from a previous prompt (a paste or piped input can carry
// both lines in one chunk).
let pending = '';

function askHidden(prompt: string): Promise<string> {
  return new Promise((done) => {
    const stdin = process.stdin;
    process.stdout.write(prompt);
    let value = '';
    // Walk input char by char: a chunk can hold many characters. Returns true
    // once Enter is seen; anything after it is kept for the next prompt.
    const feed = (text: string): boolean => {
      const chars = [...text.replace(/\u001b\[20[01]~/g, '')];
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          let rest = chars.slice(i + 1).join('');
          if (ch === '\r' && rest.startsWith('\n')) rest = rest.slice(1);
          pending = rest;
          return true;
        } else if (ch === '\u0003') {
          process.exit(130);
        } else if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
      return false;
    };
    const finish = () => {
      stdin.setRawMode?.(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stdout.write('\n');
      done(value);
    };
    const onData = (chunk: string) => { if (feed(chunk)) finish(); };
    const buffered = pending;
    pending = '';
    if (feed(buffered)) { process.stdout.write('\n'); done(value); return; }
    stdin.setRawMode?.(true);
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.resume();
  });
}

async function findUserId(email: string): Promise<string | null> {
  for (let page = 1; page < 50; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    const hit = data.users.find((u) => u.email?.toLowerCase() === email);
    if (hit) return hit.id;
    if (data.users.length === 0) return null; // the API may cap perPage below 1000
  }
  return null;
}

(async () => {
  const pw = await askHidden('New password: ');
  const again = await askHidden('Repeat password: ');
  if (pw !== again) { console.error('Passwords do not match.'); process.exit(1); }
  if (pw.length < 6) { console.error('Password must be at least 6 characters.'); process.exit(1); }
  for (const email of emails) {
    const id = await findUserId(email);
    if (!id) { console.error(`No account for ${email}`); continue; }
    const { error } = await admin.auth.admin.updateUserById(id, { password: pw });
    console.log(error ? `FAILED ${email}: ${error.message}` : `Password set for ${email}`);
  }
  process.exit(0);
})();
