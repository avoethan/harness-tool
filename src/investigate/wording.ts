/**
 * How a review comment reads. A finding becomes a comment that a teammate
 * (sometimes the reviewer's own lead) reads on GitHub, so `harness investigate
 * check` also reads the words: it sends a comment back when it talks about the
 * author instead of the code, gives an order, talks down, asks a question that
 * already holds its answer, uses shorthand, or says more about how it was
 * checked than the finding's label and commands show.
 *
 * What a comment is made of (playbook.ts tells the agent the same):
 *
 *   a finding         what you saw, with one case in real values; why it matters; how you know
 *                     (a command and what it printed, or that you read it); an idea offered as an
 *                     idea; and, where no command shows it, room for the author to correct you
 *                     (a real question, what you could not check, or plainly tentative words)
 *   a [small] finding a few sentences, and it says it is fine to leave as it is
 *   the summary       what holds for the whole review, said once: which points need a change
 *                     before merging, and that nothing was run when nothing was
 *
 * What is true of every comment belongs in the summary. A sentence a rule asks for on each
 * comment comes back as the same sentence on each comment, and then the review reads as a form.
 *
 * Only the prose is read: text in backticks, in a fenced block or in double
 * quotes is somebody else's words (code, a ticket, an error message).
 *
 * Pure text work: no file access here.
 */
import { maskFences } from './report';

export interface WordingProblem {
  code: string;
  message: string;
  fix: string;
}

export interface WordingInput {
  /** The comment as it is posted: no label, no tags, no closing citation. */
  text: string;
  /** Tagged `[small]`. */
  small: boolean;
  /** The certainty level, 1..5 (null when the label is missing: the check says that elsewhere). */
  level: number | null;
  /** The finding names a command that was run (a code span that starts with "$ "). */
  ran: boolean;
  /**
   * The finding says what the code does when it runs ([correctness], [criteria]), not what a line says
   * ([standards]: a name, a log call, a rule of the team). Without a command, the first is a prediction.
   */
  behaviour: boolean;
}

/** A sentence longer than this is split. */
export const MAX_SENTENCE_WORDS = 40;
/** The prose of a finding (fenced blocks not counted). */
export const MAX_COMMENT_WORDS = 160;
export const MAX_SMALL_WORDS = 85;
/** A fenced block in a comment: the command and what it printed, a short script, a worked example. More than this and the point is lost. */
export const MAX_BLOCK_LINES = 25;

const NOT_READ = ' (Words in backticks or in double quotes are not read.)';

/** The prose of a text: fenced blocks blanked, a code span as the word CODE, quoted text as the word QUOTE. */
export function proseOf(text: string): string {
  return maskFences(text)
    .replace(/`[^`\n]*`/g, ' CODE ')
    .replace(/"[^"\n]{1,400}"|“[^”\n]{1,400}”/g, ' QUOTE ');
}

/** The sentences of a prose text, each on one line, without a list marker in front. */
export function sentencesOf(prose: string): string[] {
  const out: string[] = [];
  for (const line of prose.split('\n')) {
    const l = line
      .trim()
      .replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, '')
      .replace(/^>\s*/, '')
      // "e.g." and "i.e." do not end a sentence; "etc." and "vs." do not when a small letter follows
      .replace(/\b(e\.g|i\.e)\.(?=\s)/gi, '$1')
      .replace(/\b(vs|etc)\.(?=\s+[a-z(])/g, '$1');
    if (!l) continue;
    for (const s of l.split(/(?<=[.!?])\s+(?=\S)/)) {
      const t = s.replace(/\s+/g, ' ').trim();
      if (/[A-Za-z0-9]/.test(t)) out.push(t);
    }
  }
  return out;
}

function words(s: string): number {
  return (s.match(/[A-Za-z0-9][A-Za-z0-9'’_-]*/g) ?? []).length;
}

interface Rule {
  code: string;
  /** Matched against each sentence. */
  res: RegExp[];
  /** What is the matter, after the place and the quote. */
  why: string;
  fix: string;
}

const START = String.raw`^(?:(?:also|and|but|so|then|instead|here)\b,?\s+)?`;

/** The tone rules: they hold for every finding and for the summary. */
const TONE: Rule[] = [
  {
    code: 'wording-author',
    res: [
      new RegExp(String.raw`${START}you(?:'ve|'re|'d|’ve|’re|’d)?\b(?!\s+(?:may|might|know|probably know|will know)\b)`, 'i'),
      new RegExp(String.raw`${START}your\b`, 'i'),
      /\byou (?:should(?:n['’]t| not)?|need to|needed to|must(?:n['’]t| not)?|have to|had to|ought to|forgot|missed|failed|broke|neglected|overlooked|didn['’]t|did not|never|always|are (?:not|missing|ignoring)|aren['’]t|were (?:supposed|meant) to|made a|have (?:a|an) (?:bug|mistake|error|typo))\b/i,
      /\byour (?:mistake|bug|error|fault|typo|oversight|misunderstanding)\b/i,
      /\bwhy (?:did|didn['’]t|did not|would|wouldn['’]t|do|don['’]t|are|aren['’]t|have|haven['’]t) you\b/i,
      /\bdid you (?:even|actually|really|bother|ever)\b/i,
      // blame without the word "you"
      /\bshould have been (?:caught|tested|checked|noticed|spotted|seen|run)\b|\b(?:a bit |a little |some )?more care\b|\bwas (?:skipped|forgotten|missed|ignored|overlooked) when\b/i,
    ],
    why: 'is about the author, not about the code',
    fix: 'Say what the code does: "This returns ..." or "With an empty list, this returns ...", not "You return ...". A real question to the author is fine ("Is there a caller that ...?").',
  },
  {
    code: 'wording-talks-down',
    res: [
      /\b(?:obviously|simply|of course|needless to say|(?:as )?everyone knows|basic mistake|rookie|silly|sloppy|stupid|idiotic|ridiculous|terrible|awful|horrible|nonsense|careless(?:ly)?|pointless|useless|wtf)\b/i,
      // "non-trivial" and "more clearly" say nothing about the reader; "clearly wrong" does
      /(?<!\bnon-?)\btrivial(?:ly)?\b|(?<!\b(?:more|less|as|so|very|quite|too|how) )\bclearly\b(?! (?:\w+ed|says?|states?|shows?|shown|named|written|visible|marks?|separates?)\b)/i,
      // "lazy loading", a "dumb component" and "garbage collection" are names of things; these are not
      /\b(?:this|that|it|the \w+) (?:is|looks|seems) (?:just |plain |really |pretty |a bit )?(?:garbage|dumb|lazy)\b(?!-\w)(?! (?:load\w*|collect\w*|evaluat\w*|initiali\w*|import\w*|components?|bytes|values?|data|characters?)\b)|\b(?:lazy|dumb) (?:fix|approach|coding|way|idea|mistake|hack|shortcut|copy|work|job)\b|\bgarbage (?:code|change|fix|work)\b/i,
      /\b(?:just|simply) (?:use|add|change|remove|do|make|call|replace|move|rename|fix|check|wrap|return|set|put|write|delete|drop|swap|switch|need|needs)\b/i,
      /\b(?:easy|simple|trivial) fix\b|\bit(?:['’]s| is) (?:easy|simple|trivial) to\b|\bshould be (?:easy|simple|trivial|obvious)\b|\ball (?:you|we) (?:need|have) to do\b/i,
      /\bcommon knowledge\b|\b\w+-(?:second|minute) (?:fix|change|job)\b|\b(?:doesn['’]t|does not) take much to\b|\b(?:easy|plain) to see\b|\bas (?:you|we all|everyone) knows?\b|\bgoes without saying\b/i,
    ],
    why: 'can read as talking down',
    fix: 'Leave the word out: the sentence says the same without it, and what is plain to one reader is not plain to the next.',
  },
  {
    code: 'wording-verdict',
    res: [
      /\b(?:this|that|it|the (?:code|change|function|logic|approach|implementation|test|method|naming|name))(?: here)? (?:is|looks|seems|feels) (?:(?:just|plain|simply|completely|totally|really|very|quite|pretty|a bit|kind of) )?(?:wrong|bad|ugly|messy|a mess|hacky|a hack|poor|broken|incorrect|confusing|weird|odd|strange|off|not right|not good|not correct)[.!]?$/i,
      // a feeling in place of the facts
      /\b(?:doesn['’]t|does not|don['’]t|do not) (?:feel|look|seem) right\b|\b(?:isn['’]t|is not|aren['’]t|are not|not) good enough\b|\bmore (?:complicated|complex) than (?:it|they|this|that) needs? to be\b|\b(?:don['’]t|do not|doesn['’]t|does not) (?:give|fill) me (?:with )?(?:much |any |a lot of )?confidence\b|\b(?:won['’]t|will not|(?:don['’]t|do not) (?:believe|think) (?:it|this|that) will|doubt (?:it|this|that) will) (?:hold up|scale)\b|\bover-?engineered\b|\boverkill\b|\bnot (?:be )?comfortable (?:shipping|merging|approving)\b/i,
    ],
    why: 'is a verdict without the facts',
    fix: 'Say what happens instead: what goes in, what comes out, and what you expected ("With an empty list this returns `null`; the page expects `[]`.").',
  },
  {
    code: 'wording-order',
    res: [
      new RegExp(
        String.raw`${START}(?:please\b|kindly\b|fix\b|change\b|remove\b|rename\b|replace\b|delete\b|drop\b|revert\b|refactor\b|rewrite\b|extract\b|make sure\b|ensure\b|don['’]?t\b|do not\b|never\b|always\b|avoid\b|stop\b|use\b(?! cases?\b)|add\b|move\b|handle\b|wrap\b|update\b|switch\b(?! (?:statements?|cases?)\b))`,
        'i',
      ),
      /\b(?:must|has to|have to) be (?:fixed|changed|removed|renamed|rewritten|refactored|replaced|deleted|reverted|moved|updated|added|handled)\b/i,
    ],
    why: 'reads as an order',
    fix: 'Offer it as an idea, with its reason: "Could we return an empty array here? Then the page shows its empty state." or "One idea: ...". To show a case, write "With an empty list, ..." and not "Add an empty list and ...".',
  },
  {
    code: 'wording-leading-question',
    res: [
      /\b(?:have you (?:considered|thought about|tried|looked at)|did you (?:consider|think about|mean to|forget)|don['’]?t you think|do you (?:really|actually)|why not (?:just|simply)|why (?:isn['’]t|aren['’]t|doesn['’]t|don['’]t|wasn['’]t|weren['’]t|not use)|shouldn['’]?t (?:this|that|it|we|you|there)|isn['’]?t (?:this|that|it)|wouldn['’]?t it be|couldn['’]?t (?:this|that|it|you|we) (?:just|simply)|are you sure|is there (?:a|any) reason (?:you|why you)|what(?:['’]s| is) the point of|what were you)\b/i,
      /\b(?:do|did|does) (?:we|this|that|it) really\b|\bat all\?|\b(?:is|was|were) (?:this|that|it|any of this) (?:even|really) |\bhow is (?:this|that|it) (?:supposed|meant|going) to\b|\bis there (?:a|any) reason (?:this|that|it|the \w+) (?:ignores|skips|breaks|bypasses|duplicates)\b/i,
      /\b(?:really|seriously|honestly|on earth)\b.*\?$/i,
      /^(?:why would (?:we|you|anyone|this|it)|who is going to|did (?:this|that|it|anyone) ever|isn['’]?t)\b/i,
    ],
    why: 'is a question that already holds its answer, which reads as criticism',
    fix: 'Say what you saw as a plain statement. Then ask a real question about the part you could not check: "Is there a caller that never passes an empty list?", "Did you see the same?".',
  },
  {
    code: 'wording-formula',
    res: [/\b(?:does|do) (?:that|this|these) make sense\b|\bmakes? sense\?|,\s*(?:right|no|yeah|ok|okay)\?|\bwdyt\b|^thoughts\?$|\bjust my two cents\b|\bhope (?:that|this) helps\b/i],
    why: 'is a set phrase, not a question about this finding',
    fix: 'Leave it out, or ask about the one thing you could not check for this finding.',
  },
  {
    code: 'wording-shorthand',
    res: [/\b(?:LGTM|IMO|IMHO|IIRC|AFAIK|AFAICT|PTAL|TBH|FWIW|TL;?DR|SGTM|NACK|nit|nits|nitpick\w*|bikeshed\w*|footgun|code smell|smelly|anti-?patterns?|yak[- ]shav\w*|RTFM)\b/i, /\b(?:DRY|YAGNI|KISS|SRP|N\+1|IIUC|OBOE|TOCTOU|YMMV|ICYMI|BTW|FYI|ACK|WIP|TIL|IDK|ASAP)(?![\w+])/],
    why: 'is shorthand a reader may not know (and a label is not a reason)',
    fix: 'Write it out in plain words, and say the reason the label stands for.',
  },
  {
    code: 'wording-elsewhere',
    res: [/\b(?:comments|findings) (?:above|below)\b|\b(?:previous|earlier|next|other|first|second|third|fourth|last) (?:comment|finding)s?\b|\bfinding \d+\b|\bas (?:mentioned|noted|said|described) (?:above|earlier|before)\b/i],
    why: 'points at another comment by its position',
    fix: 'Each comment is posted on its own line of the diff, and GitHub orders them by file and line, not as the report does. Name what you mean in the same sentence: the file and the line ("my comment on line 6 of `report.js`"), or the thing itself ("the sort on line 3").',
  },
];

/** A label or a heading in front of a paragraph. */
const LABEL_LINE_RE =
  /^(?:#{1,6}\s|\[[A-Za-z][^\]\n]{0,30}\]\s|(?:performance|security|correctness|style|naming|tests?|testing|docs?|readability|maintainability|design|nit|minor|major|blocker|optional|question|suggestion)\s+[\u2014\u2013-]\s|(?:\*\*|__)[^*_\n]{1,40}(?:\*\*|__)\s*:?|(?:low|high|medium|top) priority\b[^.:\n]{0,24}:|(?:\*\*|__)?(?:nit|nitpick|minor|major|blocker|blocking|non-?blocking|critical|suggestion|issue|question|praise|todo|important|note|optional|bug|severity|priority|fix|problem|why|evidence|what|impact|proposal|recommendation|how I know|what I saw|why it matters)(?:\s*\([^)\n]{0,30}\))?\s*:)/i;

function quote(s: string, max = 70): string {
  const t = s.replace(/\bCODE\b/g, '`...`').replace(/\bQUOTE\b/g, '"..."').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3).trimEnd()}...` : t;
}

/** The tone problems of a text (a finding's comment, or the summary); `where` names it ("Finding 2 (line 14)"). */
export function toneProblems(where: string, text: string): WordingProblem[] {
  const out: WordingProblem[] = [];
  const prose = proseOf(text);
  const sentences = sentencesOf(prose);
  for (const rule of TONE) {
    // "my other comment on line 6 of `report.js`" names its place: the reader can find it wherever GitHub puts it
    const named = rule.code === 'wording-elsewhere' ? /\blines? \d+/i : null;
    const hit = sentences.find((s) => rule.res.some((re) => re.test(s)) && !named?.test(s));
    if (hit) out.push({ code: rule.code, message: `${where}: "${quote(hit)}" ${rule.why}.`, fix: `${rule.fix}${NOT_READ}` });
  }
  const label = prose.split('\n').map((l) => l.trim()).find((l) => LABEL_LINE_RE.test(l));
  if (label) {
    out.push({
      code: 'wording-label',
      message: `${where} carries a heading or a label in front ("${quote(label, 40)}").`,
      fix: 'A comment reads as a person wrote it: plain sentences, no heading, no bold label, no "nit:" or "Blocker:" in front. A point the author can leave says so in a sentence ("Small thing, fine to leave as it is").',
    });
  }
  const long = sentences.find((s) => words(s) > MAX_SENTENCE_WORDS);
  if (long) out.push({ code: 'wording-long-sentence', message: `${where} has a sentence of ${words(long)} words ("${quote(long, 50)}").`, fix: `Split it into two or three sentences, the point first (at most ${MAX_SENTENCE_WORDS} words each).` });
  return out;
}

/** Something was run, said in the comment. */
const RAN_RE = /\b(?:I(?:['’]ve| have)? (?:ran|run|re-?ran|tested|executed|reproduced|verified|confirmed|measured|timed|benchmarked|profiled|tried (?:it|this|that|the)|added a test|wrote a test)|I can confirm|I clicked|I (?:loaded|opened|reloaded|refreshed) the (?:page|app|site|form|screen)|in my browser|when I (?:ran|run|tested|tried)|after (?:running|re-?running) (?:the |all the |all )?(?:tests?|suite|build|it|this|that)\b|on my (?:machine|laptop|computer)|my (?:test|script)|(?:the |all (?:of )?the |all )?tests (?:all )?(?:pass|passed|fail|failed|are green|were green|went green)|(?:with|after) (?:this|that|the) (?:change|fix|suggestion),? (?:the |my |all )?(?:tests?|suite|build|it) (?:pass(?:es|ed)?|works?|is green|goes green))\b/i;
/** How it is known without running it, or that it was not run. */
const HOW_KNOWN_RE =
  /\b(?:I(?:['’]ve| have)? (?:only )?(?:read|traced|followed|walked|looked|went through|checked|compared|searched)|I (?:could(?: not|n['’]t)|did(?: not|n['’]t)|cannot|can['’]t) (?:find|see)|reading (?:the|this|through)|from (?:reading|the diff|the code|the ticket)|by (?:reading|hand)|on paper|(?:have|has|did|was|were)(?: not|n['’]t) (?:been )?(?:run|ran|tested)|not run|without running|the ticket (?:says|asks|lists|wants|states|names)|the (?:team(?:['’]s)? )?(?:rule|standard|guide|convention)s? (?:says?|is|are|asks?))\b/i;
/**
 * Whether the idea was tried: that it was not, that it was ("I tried that on a copy"), or something said about
 * the change itself ("with this change ..."). "I ran `...` and it printed ..." alone is about the problem, not the idea.
 */
const TRIED_RE = /\b(?:not|n['’]t|never) (?:been )?(?:run|ran|tested|tried)\b|\buntested\b|\bwithout (?:running|testing|trying)\b|\btried\b|\b(?:with|after|on) (?:this|that|the) (?:change|fix|suggestion|line)\b|\b(?:a|the|my) (?:plain )?cop(?:y|ies)\b|\b(?:on|in|against|with) (?:(?:two|both|plain|scratch|separate) )*cop(?:y|ies)\b/i;
/** The author is given room: something the reviewer could not check, or may have wrong. */
const OPENING_RE =
  /\b(?:I (?:may|might|could) (?:well )?(?:have (?:missed|misread|overlooked)|be (?:wrong|missing|mistaken))|I (?:did not|didn['’]t|could not|couldn['’]t|cannot|can['’]t) (?:find|see|check|tell|rule out|confirm)|I (?:have not|haven['’]t|did not|didn['’]t) (?:verified|verify|checked|check|confirmed|confirm|timed|time|measured|measure|tried|try|looked|look|loaded|load|opened|open|printed|print)|I am going (?:from|by)|I['’]m going (?:from|by)|I (?:am|['’]m) not sure|I (?:do not|don['’]t) know|I found no\b|there (?:may|might|could) (?:well )?be|if I (?:have |['’]ve )?(?:misread|missed|got)|correct me|tell me if|let me know if|happy to be (?:wrong|corrected)|not sure (?:if|whether))/i;
/** Plainly tentative words: the writer says it as a reading, not as a ruling. */
const TENTATIVE_RE =
  /\b(?:might|may|maybe|perhaps|probably|possibly|likely|I (?:think|believe|suspect|wonder|expect|guess|assume)|it (?:looks|seems|appears)|(?:looks|seems|appears) (?:like|as if|as though|to)|as far as I can (?:see|tell)|from what I (?:can see|saw|read)|my (?:reading|guess|understanding)|if I (?:read|understand)|unless)\b/i;
/** Nothing was run, or the findings come from reading: said in the summary for a review that ran nothing. */
const NOT_RUN_RE =
  /\b(?:(?:did|have|has|was|were|do|does)(?: not|n['’]t) (?:been )?(?:run|ran|tested|try|tried|execute|executed)|not run|nothing was run|ran nothing|without running|only read|by (?:reading|hand)|from reading|read(?:ing)? (?:the|this|through|every|each|all)|I read)\b/i;
/** How much it matters. */
const MATTERS_RE =
  /\b(?:merg(?:e|es|ed|ing)|block(?:s|ed|ing|er)?|follow[- ]?ups?|ships?|shipped|shipping|releas(?:e|es|ed|ing)|lands?|goes in|go in|urgent|important|serious|must|worth (?:fixing|changing|sorting|a fix|a look|doing|a change)|needs? (?:a change|fixing|changing|a fix|sorting|to change|to be fixed|to be changed|a look)|can wait|could wait|hold (?:this|it|the (?:pull request|PR|change)) up|separate (?:ticket|pull request|PR|change)|later (?:ticket|pull request|PR|change))\b/i;
/** A small point says the author can leave it. */
const LEAVE_RE =
  /\b(?:fine to (?:leave|keep|ignore|skip)|(?:ok|okay|happy) to (?:leave|keep)|feel free to (?:leave|ignore|skip|keep)|up to you|your call|no need to change|(?:doesn['’]t|does not|need not|needn['’]t) (?:need to )?(?:change|block|hold)|not blocking|can stay|could stay|happy either way|either (?:way )?is fine|fine either way|fine as (?:it )?is|only if you (?:like|want|agree)|take it or leave it|leave (?:it|this) as (?:it )?is|(?:can|could|may) (?:well )?wait|(?:for|in) a later (?:change|branch|pull request)|not (?:needed|necessary|required|urgent) (?:for|before|in) (?:this|the) (?:change|merge|branch|pull request)|not urgent|no rush|no (?:change|action) (?:is )?needed|optional)\b/i;

function hasExample(text: string): boolean {
  return /`[^`\n]+`|^\s*(?:`{3,}|~{3,})/m.test(text) || /\d/.test(maskFences(text)) || /"[^"\n]+"|“[^”\n]+”/.test(text);
}

/** The opening fence lines of a text (`suggestion`, `ts`, ...), lower case. */
export function fenceInfos(text: string): string[] {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) fence = null;
    } else if (m) {
      fence = m[1];
      out.push(m[2].toLowerCase());
    }
  }
  return out;
}

/** The number of lines inside each fenced block of a text. */
export function fenceLengths(text: string): number[] {
  const out: number[] = [];
  let fence: string | null = null;
  let n = 0;
  for (const line of text.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
        out.push(n);
        fence = null;
      } else n++;
    } else if (m) {
      fence = m[1];
      n = 0;
    }
  }
  if (fence) out.push(n);
  return out;
}

/** The questions a comment asks, lower case without punctuation (to see the same one asked twice). */
export function questionsOf(text: string): string[] {
  // what stands in backticks or quotes is part of the question here: "Is `a` ever empty?" and "Is `b` ever empty?" are two questions
  const plain = maskFences(text).replace(/[`"\u201c\u201d]([^`"\u201c\u201d\n]*)[`"\u201c\u201d]/g, (_m, inner: string) => inner.replace(/[.!?]/g, ' '));
  return sentencesOf(plain)
    .filter((s) => s.endsWith('?'))
    .map((s) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** Every wording problem of one finding's comment; `where` names it ("Finding 2 (line 14)"). */
export function findingWording(where: string, f: WordingInput): WordingProblem[] {
  const out = toneProblems(where, f.text);
  const prose = proseOf(f.text);
  const sentences = sentencesOf(prose);
  const n = words(prose);
  const ranSaid = sentences.find((s) => RAN_RE.test(s));
  if (ranSaid && !f.ran) {
    out.push({
      code: 'wording-claims-run',
      message: `${where} says something was run ("${quote(ranSaid)}"), and names no command.`,
      fix: 'Name the command as you typed it in the shell, in backticks and starting with "$ " (`$ <command>`; a function call is not a command), show what it printed under it in a fenced block of the finding or under "## Checked", and label the finding [C4 ran]. If you read the code and did not run it, say that: "I read this and followed it by hand; I have not run it."',
    });
  }
  const longest = Math.max(0, ...fenceLengths(f.text));
  if (longest > MAX_BLOCK_LINES) {
    out.push({
      code: 'wording-block-long',
      message: `${where} holds a block of ${longest} lines.`,
      fix: `A block in a comment has at most ${MAX_BLOCK_LINES} lines, or the point is lost in it. Keep the command and the lines of its output that show the point. A longer script of your own stays in the scratch folder: say in a sentence or two what it does, name the file under "## Checked", and the user can pass it on when the author asks.`,
    });
  }
  const suggestion = fenceInfos(f.text).includes('suggestion');
  if (suggestion && !TRIED_RE.test(prose)) {
    out.push({
      code: 'wording-suggestion-tried',
      message: `${where} offers a suggested change and does not say whether it was tried.`,
      fix: 'Say it in one sentence: "I have not tried this change." or "I tried it on a copy in the scratch folder: `$ <command>` printed ...". What you ran to show the problem does not say it.',
    });
  }
  if (f.small) {
    // words are the measure: six short sentences read more easily than three long ones
    if (n > MAX_SMALL_WORDS) {
      out.push({ code: 'wording-small-long', message: `${where} is tagged [small] and runs to ${n} words.`, fix: `A small point is a few short sentences (at most ${MAX_SMALL_WORDS} words; a fenced block is not counted): what you noticed, why you mention it, and that it is fine to leave. If it needs more, it is not small: remove the tag.` });
    }
    if (!LEAVE_RE.test(prose)) {
      out.push({ code: 'wording-small-leave', message: `${where} is tagged [small] and does not say the author can leave it.`, fix: 'Say so in plain words: "Small thing, fine to leave as it is." or "Up to you." If it does need a change before merging, remove the tag.' });
    }
    return out;
  }
  if (n > MAX_COMMENT_WORDS) out.push({ code: 'wording-long', message: `${where} runs to ${n} words.`, fix: `Keep a comment under ${MAX_COMMENT_WORDS} words (a fenced block is not counted): the point first, one case, the reason, how you know. What holds for the whole review goes under "## Summary", once.` });
  if (!hasExample(f.text)) {
    out.push({ code: 'wording-example', message: `${where} shows no case: no value, no name from the code, nothing quoted.`, fix: 'Show one case with real values, so a reader who has not opened the code can follow: "With an empty list, `total` comes back as `null`, and the page shows "null items"."' });
  }
  // A command and what it printed speak for themselves, and so does a line that breaks a rule of the team. What the
  // code will do, said from reading alone, can be wrong in a way its writer cannot see: such a finding leaves the
  // author room, with a question, with what was not run or not found, or in plainly tentative words.
  if (f.behaviour && !f.ran && !prose.includes('?') && !OPENING_RE.test(prose) && !HOW_KNOWN_RE.test(prose) && !TENTATIVE_RE.test(prose)) {
    out.push({
      code: 'wording-opening',
      message: `${where} is from reading the code and states it as settled: it asks nothing, and does not say what was not run or not checked.`,
      fix: 'Leave the author room, in your own words and about this finding: that you read it and did not run it, what you could not check ("I found no other caller, but there may be one outside this repository"), or a real question ("Is there a caller that never passes an empty list?"). Or run the case (step "To try a case" above) and name the command.',
    });
  }
  return out;
}

export interface SummaryContext {
  /** Findings of the review. */
  findings: number;
  /** Findings the author is asked to act on (not tagged `[small]`). */
  asks: number;
  /** Some finding names a command that was run. */
  reviewRan: boolean;
}

/**
 * The wording of "## Summary", the review body: the tone of a comment, and what holds for the whole review said
 * once here, so that no comment has to carry it.
 */
export function summaryWording(text: string, c: SummaryContext): WordingProblem[] {
  const out = toneProblems('"## Summary"', text);
  const prose = proseOf(text);
  if (c.asks && !MATTERS_RE.test(prose)) {
    out.push({
      code: 'wording-summary-matters',
      message: '"## Summary" does not say how much the findings matter.',
      fix: 'Say it once here, so that no comment has to: which points you think need a change before this merges, and which can wait ("Two things I think need a change before this merges: the empty list and the page count. The point about logging is fine to leave.").',
    });
  }
  if (c.findings && !c.reviewRan && !NOT_RUN_RE.test(prose)) {
    out.push({
      code: 'wording-summary-not-run',
      message: '"## Summary" does not say that the findings come from reading the code (no finding names a command that was run).',
      fix: 'Say it once here, so that no comment has to: "I read the change and followed each case by hand; I did not run them." Add what you did run (the tests, for one).',
    });
  }
  return out;
}

/** A sentence that reports what was seen: "On main the same command prints `[ 1, 2 ]`." */
const EVIDENCE_RE = /\b(?:print(?:s|ed)?|return(?:s|ed)?|gives?|gave|show(?:s|ed)?|fail(?:s|ed)?|pass(?:es|ed)?|throws?|threw|stop(?:s|ped)?|comes? back|came back)\b/i;
/** How many words of a sentence make its opening, and on how many findings the same opening is a form. */
const OPENING_WORDS = 6;
const SAME_OPENING_FINDINGS = 3;

/**
 * The same opening words on several findings ("I think this needs fixing before ..." four times): a form, not a
 * comment about each. Only plain prose is compared: a sentence that opens on a command or a value, or says what
 * something printed or returned, is evidence and may recur, and so may an honest "I have not run it" and "fine to leave".
 */
export function repeatedOpenings(findings: Array<{ n: number; text: string }>): WordingProblem[] {
  const seen = new Map<string, { ns: number[]; shown: string }>();
  for (const f of findings) {
    const mine = new Set<string>();
    for (const s of sentencesOf(proseOf(f.text))) {
      // the opening as written (apostrophes kept), a little longer than what is compared
      const opening = s.split(/\s+/).slice(0, OPENING_WORDS + 2).join(' ');
      if (s.endsWith('?') || TRIED_RE.test(opening) || HOW_KNOWN_RE.test(opening) || LEAVE_RE.test(opening) || EVIDENCE_RE.test(opening)) continue;
      const w = s.replace(/[^A-Za-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
      if (w.length < OPENING_WORDS) continue;
      const head = w.slice(0, OPENING_WORDS);
      if (head.includes('CODE') || head.includes('QUOTE')) continue;
      const k = head.join(' ').toLowerCase();
      if (mine.has(k)) continue;
      mine.add(k);
      const e = seen.get(k) ?? { ns: [], shown: head.join(' ') };
      e.ns.push(f.n);
      seen.set(k, e);
    }
  }
  const out: WordingProblem[] = [];
  for (const e of seen.values()) {
    if (e.ns.length < SAME_OPENING_FINDINGS) continue;
    const list = `${e.ns.slice(0, -1).join(', ')} and ${e.ns[e.ns.length - 1]}`;
    out.push({
      code: 'wording-same-opening',
      message: `Findings ${list} each have a sentence that starts "${e.shown} ...".`,
      fix: 'Said once it is your judgement; said on every comment it reads as a form. Say it once under "## Summary", or say in each comment what is particular to it.',
    });
  }
  return out;
}

/** The lines of a comment's suggested change (the content of its fenced `suggestion` block), or null. */
export function suggestionOf(text: string): string[] | null {
  let fence: string | null = null;
  let lines: string[] | null = null;
  for (const line of text.split('\n')) {
    const m = /^\s*(`{3,}|~{3,})\s*([^\s`]*)/.exec(line);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && line.trim() === m[1]) {
        if (lines) return lines;
        fence = null;
      } else lines?.push(line);
    } else if (m) {
      fence = m[1];
      if (m[2].toLowerCase() === 'suggestion') lines = [];
    }
  }
  return lines;
}

/** The same question closing several findings: a set phrase, not a question about each. */
export function repeatedQuestions(findings: Array<{ n: number; text: string }>): WordingProblem[] {
  const seen = new Map<string, number[]>();
  for (const f of findings) for (const q of new Set(questionsOf(f.text))) seen.set(q, [...(seen.get(q) ?? []), f.n]);
  const out: WordingProblem[] = [];
  for (const [q, ns] of seen) {
    if (ns.length < 2 || words(q) < 3) continue;
    out.push({ code: 'wording-same-question', message: `Findings ${ns.join(' and ')} ask the same question ("${quote(q, 60)}?").`, fix: 'Ask each about what you could not check for that finding; a question repeated on every comment reads as a set phrase.' });
  }
  return out;
}
