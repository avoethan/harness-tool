/**
 * The stand-in for an agent's command line in the tests of the second reader (`verify --run`): a script put on PATH
 * under the agent's name. It reads the reader's text from the file its task names, fills the template in it ("holds"
 * for every entry), and answers the way the program it stands for does. What it does is set by FAKE_READER (for one
 * name alone by FAKE_READER_<NAME>), what `auth status` answers by FAKE_READER_AUTH (FAKE_READER_AUTH_<NAME>).
 */
export const FAKE = `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const name = path.basename(process.argv[1]);
// what this stand-in does can be set for one name alone (FAKE_READER_DEVIN_FED, FAKE_READER_AUTH_DEVIN_FED)
const own = name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
const mode = process.env['FAKE_READER_' + own] || process.env.FAKE_READER || 'holds';
const auth = process.env['FAKE_READER_AUTH_' + own] || process.env.FAKE_READER_AUTH || '';
// \`devin auth status\`: no session, no reading; the words are the answer (the exit code is 0 either way)
if (args[0] === 'auth') {
  process.stdout.write(auth === 'out' ? 'Not logged in.\\n  Credentials path: /x/devin/credentials.toml\\nRun \`devin auth login\` to authenticate.\\n' : auth === 'silent' ? '' : 'Logged in as reader@example.test\\n');
  process.exit(0);
}
// a session nobody is signed in to: the sign-in menu, and then it waits
if (mode === 'menu') {
  process.stdout.write('How would you like to log in?\\n\\n  1. Log in with browser\\n  2. Paste a token manually\\n  3. Log in with Windsurf for enterprise\\n');
  setTimeout(() => process.exit(0), 60000);
  return;
}
if (process.env.FAKE_READER_LOG) fs.appendFileSync(process.env.FAKE_READER_LOG, JSON.stringify({ name, args, pid: process.pid, cwd: process.cwd(), reader: process.env.HARNESS_READER || '', agent: process.env.HARNESS_AGENT || '', claudecode: process.env.CLAUDECODE || '' }) + '\\n');
const i = args.indexOf('-p');
const task = i >= 0 ? args[i + 1] : args[args.length - 1];
const file = /Read the file (.+) and do exactly what it says/.exec(task)[1];
const text = fs.readFileSync(file, 'utf8');
const inv = /"investigation": "(i-[0-9a-f]{10})"/.exec(text)[1];
const print = (/"print": "([0-9a-f]+)"/.exec(text) || [])[1];
const verdicts = text.split('\\n').filter((l) => /^\\s+\\{ "id": "[0-9a-f]{8}"/.test(l)).map((l) => {
  const v = { id: /"id": "([0-9a-f]{8})"/.exec(l)[1] };
  if (l.includes('"asks"')) v.asks = 'One point: what the comment says.';
  if (l.includes('"asked"')) v.asked = 'yes';
  if (l.includes('"agrees"')) v.agrees = 'rightly';
  v.verdict = 'holds';
  v.why = 'The cited line shows it.';
  return v;
});
if (mode === 'wrong') Object.assign(verdicts[0], { verdict: 'does not hold', why: 'The cited line shows something else.' });
const answer = Object.assign({ version: 1, investigation: inv }, print ? { print } : {}, { verdicts });
function go() {
  if (mode === 'fail') {
    process.stderr.write('error: not logged in. Run the login command first.\\n');
    process.exit(3);
  }
  // Devin in a folder it was not told to trust: it ends at once, with these words (wording of its program)
  if (mode === 'untrusted') {
    process.stderr.write('Error: Refusing to run in an untrusted workspace ' + process.cwd() + '\\n\\nStart \`' + name + '\` interactively in this directory to trust it, or set \`respect_workspace_trust: false\` in your config to restore the previous behavior\\n');
    process.exit(1);
  }
  if (mode === 'edits') fs.appendFileSync(process.env.FAKE_READER_EDIT, '\\n// touched while reading\\n');
  const said = mode === 'nojson' ? 'I read every entry and they look fine to me.' : 'Here is what I found: { not json }.\\n\\n\`\`\`json\\n' + JSON.stringify(answer, null, 2) + '\\n\`\`\`\\n';
  if (name === 'claude') process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: said, session_id: 'sess-main', num_turns: 4, total_cost_usd: 0.01, permission_denials: [] }) + '\\n');
  else if (name === 'codex') {
    fs.writeFileSync(args[args.indexOf('-o') + 1], said);
    process.stdout.write('working ...\\n');
  } else process.stdout.write(said);
}
const delay = Number(process.env.FAKE_READER_DELAY_MS || 0);
if (delay) setTimeout(go, delay);
else go();
`;
