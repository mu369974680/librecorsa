/**
 * Gemini issue checks (`.github/scripts/issue_gemini.mjs`): candidate shortlisting, permission-proof and language
 * helpers on real issue fixtures, and the whole job against a mocked Gemini API and GitHub client (labels, the single
 * comment, skipping closed and maintainer issues, one failing check not stopping the others). No network.
 *
 *   npx tsx scripts/verify/verify-issue-gemini.ts
 */
import {
  DUPLICATE_GRACE_DAYS,
  MARKER,
  closeModelOnlyCars,
  closeStaleDuplicates,
  buildComment,
  fenceText,
  issueKind,
  parseTranslation,
  proofImageUrls,
  requestFormFlags,
  runGeminiTriage,
  shortlistCandidates,
  userWrittenText,
} from "../../.github/scripts/issue_gemini.mjs";
import { findRiskyLinks } from "../../.github/scripts/attachment_guard.mjs";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(64)} ${detail}`);
  if (!ok) failed++;
}

type Issue = { number: number; title: string; body: string; state?: string; labels?: string[]; author_association?: string; pull_request?: unknown };

const request = (number: number, title: string, fields: Record<string, string>): Issue => ({
  number,
  title,
  state: "open",
  labels: ["content-request"],
  author_association: "NONE",
  body: Object.entries(fields)
    .map(([k, v]) => `### ${k}\n\n${v}`)
    .join("\n\n"),
});
const bug = (number: number, title: string, what: string, extra: Record<string, string> = {}): Issue => ({
  number,
  title,
  state: "open",
  labels: ["bug"],
  author_association: "NONE",
  body: Object.entries({ "What happened?": what, "Steps to reproduce": "Drive into the pit lane and stop.", ...extra })
    .map(([k, v]) => `### ${k}\n\n${v}`)
    .join("\n\n"),
});

// Fixtures from real issues
const gt90a = request(439, "[Car request] Ford GT90", { "Model link": "https://www.overtake.gg/downloads/ford-gt90.86556/", "Creator / modder": "iballobar13" });
const gt90b = request(526, "[Car request] Ford GT90", {
  "Model link": "https://www.overtake.gg/downloads/ford-gt90.86556/",
  "Permission to use it": "The creator gave written permission",
  "Anything else?": "Sure! As long as it's for free and credit is due given, I have no problem with people redistributing my work",
});
const gt90c = request(568, "[Car request] 1995 Ford GT90", {
  "Model link": "https://www.overtake.gg/threads/ford-gt90.298688/",
  "Asked the modders?": "Yes, the modder said yes",
  "Creator / modder": "iballobar13",
  License: "Don't know",
  "Permission to use it": "The creator gave written permission",
  "Anything else?": "https://www.overtake.gg/threads/ford-gt90.298688/",
});
const spa = request(558, "[Request] spa-francorchamps", {
  "Model link": "https://www.gtplanet.net/forum/downloads/spa-francorchamps.7915/",
  "Permission to use it": "creator gave written permission",
  "Anything else?": '<img width="719" height="520" alt="Screenshot" src="https://github.com/user-attachments/assets/7d38bf0c-3032-4d1f-a503-85ee46e2e223" /> wow spa so wow',
});
const vantage = request(565, "[Car request] 2020 Aston Martin Vantage GTE", {
  "Model link": "https://sketchfab.com/3d-models/2020-aston-martin-vantage-gte-76701626966347b5ac768fafe7d2602b",
  "Asked the modders?": "Yes, they said no",
  License: "CC BY-NC / CC BY-NC-SA",
  "Permission to use it": "The license allows it",
});
const refused = request(600, "[Car request] Some GT car", {
  "Model link": "https://www.overtake.gg/downloads/some-gt.1234/",
  "Asked the modders?": "Yes, they said no",
  License: "Other license",
  "Permission to use it": "The creator gave written permission",
  "Anything else?": "please add it anyway it would be really cool",
});
const pitSink = bug(282, "[Bug] Car sunk into the pit when pitting in", "The car sinks through the ground in the pit box.");
const pitFall = bug(281, "[Bug] Pitstop falling through map", "When I pit I fall through the map.");
const mirrors = bug(535, "[Bug] i cant see ma 6 side mirrors are white", "Mirrors are white.");
const chinese = bug(571, "[Bug] AC的模组导入后无法显示外观模型，车子显示为灰色长方体", "AC的模组导入后无法显示外观模型，车子显示为灰色长方体，赛道也是", {
  "Browser and system": "Edge 159 on Windows",
  "Game details": "```text\nBuild: c2fc187 · physics 9\n```",
});

// ---- pure helpers
check("Kinds: request / bug / lap", issueKind(gt90a) === "request" && issueKind(pitSink) === "bug" && issueKind({ title: "[Lap Issue] x", body: "" }) === "lap");

const gtList = shortlistCandidates(gt90c, [pitSink, gt90a, spa, gt90b, vantage]);
check("Same model link ranks first, bugs left out", gtList[0]?.number === 526 || gtList[0]?.number === 439, gtList.map((i: Issue) => i.number).join(","));
check("Requests are only compared with requests", !gtList.some((i: Issue) => i.number === 282));
const pitList = shortlistCandidates(pitSink, [gt90a, pitFall, mirrors, pitSink]);
check("Bugs with no shared words still reach the model", pitList.some((i: Issue) => i.number === 281) && !pitList.some((i: Issue) => i.number === 282), pitList.map((i: Issue) => i.number).join(","));

check("Proof image from an <img> tag", proofImageUrls(spa.body).join() === "https://github.com/user-attachments/assets/7d38bf0c-3032-4d1f-a503-85ee46e2e223");
check("No proof images in a text-only request", proofImageUrls(gt90b.body).length === 0);
check("Sketchfab request: 'they said no' is about other modders", requestFormFlags(vantage.body).creatorSaidNo === false && requestFormFlags(vantage.body).sketchfab);
check("OverTake request: 'they said no' is flagged", requestFormFlags(refused.body).creatorSaidNo === true);
check("'the modder said yes' isn't a no", requestFormFlags(gt90c.body).creatorSaidNo === false);

const written = userWrittenText(chinese);
check("User text leaves out the game's automatic details", written.includes("灰色长方体") && !written.includes("c2fc187") && !written.includes("Edge 159"));

const fenced = fenceText("hi ```\n[click](https://evil.example) @someone <img src=x>");
check("Fenced translation can't close its fence", fenced.split("```").length === 3, JSON.stringify(fenced));
const t = parseTranslation("Language: Chinese\n\nAfter importing an AC mod the car shows as a grey box.");
check("Translation reply splits into language and text", t.language === "Chinese" && t.translation.startsWith("After importing"));
check("'Language: English' (the target, not the source) names no language", parseTranslation("Language: English\n\nA grey box.").language === "");
check("A title repeated as the description appears once", (userWrittenText(chinese).match(/赛道也是/g) ?? []).length === 1 && userWrittenText(chinese).includes("车子显示为灰色长方体"));
check("Reply without a language line is kept whole", parseTranslation("Just text").translation === "Just text");

const comment = buildComment(<Parameters<typeof buildComment>[0]>(<unknown>{
  duplicates: [{ number: 281, title: "[Bug] Pitstop `falling` [through](https://x.example) map @dev", state: "closed" }],
  translation: { language: "Chinese", translation: "see https://evil.example/patch.zip", request: "" },
}));
check("Comment starts with the marker", comment.startsWith(MARKER));
check("Comment links the duplicate by number", comment.includes("- #281 (closed): "));
check("Titles reach the comment without Markdown or mentions", !/[`[\]@]/.test(comment.split("\n").find((l: string) => l.startsWith("- #281")) ?? "x"));
check("Attachment guard finds nothing risky in the comment", findRiskyLinks(comment).length === 0);
check("Nothing found means no comment", buildComment({}) === "");

// ---- the whole job, mocked
type Call = { url: string; body: any };
function mockGemini(opts: { dupYes?: number[]; nonEnglish?: number; consent?: number; known?: string; failDecisions?: boolean }) {
  const calls: Call[] = [];
  const json = (data: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json", ...headers } });
  const fetchImpl = async (url: string, init: any = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : init.body;
    calls.push({ url, body });
    if (url.startsWith("https://github.com/user-attachments/")) {
      return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } });
    }
    if (url.endsWith("/upload/v1beta/files")) return json({}, { "x-goog-upload-url": "https://upload.example/session1" });
    if (url === "https://upload.example/session1") return json({ file: { uri: "https://generativelanguage.googleapis.com/v1beta/files/abc", name: "files/abc" } });
    if (url.endsWith("/v1beta/decisions")) {
      if (opts.failDecisions) return new Response("quota", { status: 429 });
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries<any>(body.questions)) {
        if (key.startsWith("dup_")) {
          const n = Number(key.slice(4));
          const p = opts.dupYes?.includes(n) ? 0.95 : 0.05;
          answers[key] = { type: "noul", noul: p, confidence: Math.max(p, 1 - p) };
        } else if (key === "non_english") answers[key] = { type: "noul", noul: opts.nonEnglish ?? 0.02, confidence: 0.98 };
        else if (key === "shows_consent") answers[key] = { type: "noul", noul: opts.consent ?? 0.9, confidence: 0.9 };
        else if (key === "known_issue") {
          const choice = opts.known ?? "none";
          answers[key] = { type: "choice", choice, confidence: 0.9, probabilities: Object.fromEntries(Object.keys(q.criteria).map((k) => [k, k === choice ? 0.9 : 0.1 / (Object.keys(q.criteria).length - 1)])) };
        }
      }
      return json({ answers, usage: { total_output_tokens: 0 } });
    }
    if (url.includes(":generateContent")) {
      const prompt: string = body.contents[0].parts[0].text;
      const text = prompt.startsWith("Translate the GitHub issue")
        ? "Language: Chinese\n\nAfter importing an AC mod the car shows as a grey box."
        : "- **重现步骤** — 请列出具体步骤";
      return json({ candidates: [{ content: { parts: [{ text }] } }] });
    }
    return new Response("not found", { status: 404 });
  };
  return { calls, fetchImpl };
}

function mockGithub(issue: Issue, others: Issue[], comments: { body: string }[] = []) {
  const posted: { labels: string[]; comments: string[]; created: string[] } = { labels: [], comments: [], created: [] };
  const github = {
    rest: {
      issues: {
        get: async () => ({ data: issue }),
        listComments: Symbol("listComments"),
        listForRepo: async ({ page }: { page: number }) => ({ data: page === 1 ? others : [] }),
        createLabel: async ({ name }: { name: string }) => posted.created.push(name),
        addLabels: async ({ labels }: { labels: string[] }) => posted.labels.push(...labels),
        createComment: async ({ body }: { body: string }) => posted.comments.push(body),
      },
    },
    paginate: async () => comments,
  };
  return { github, posted };
}

// tsx runs the suites as CommonJS, which has no top-level await
async function main(): Promise<void> {
  const quiet = () => {};
  const base = { owner: "librecorsa", repo: "librecorsa", apiKey: "test-key", log: quiet };

  {
    const g = mockGemini({ dupYes: [281] });
    const { github, posted } = mockGithub(pitSink, [pitFall, mirrors, gt90a, pitSink]);
    await runGeminiTriage({ ...base, github, issueNumber: 282, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check("Duplicate: label and one comment linking #281", posted.labels.join() === "possible-duplicate" && posted.comments.length === 1 && posted.comments[0].includes("#281"));
    const dec = g.calls.find((c) => c.url.endsWith("/decisions"))!;
    check("Decision request names the model and asks per candidate", dec.body.model === "gemini-decision-2" && "dup_281" in dec.body.questions && "dup_535" in dec.body.questions && !("dup_439" in dec.body.questions));
  }

  {
    const g = mockGemini({ known: "phone_performance" });
    const lag = bug(593, "[Bug] It's lagging so much on my phone", "Lagging so much on my vivo phone, 15 fps.");
    const { github, posted } = mockGithub(lag, [mirrors]);
    await runGeminiTriage({ ...base, github, issueNumber: 593, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check("Known issue: posts the maintainer's reply", posted.comments[0]?.includes("Cap to 30 fps") && posted.labels.length === 0);
  }

  {
    const g = mockGemini({ consent: 0.05 });
    const { github, posted } = mockGithub(gt90c, []);
    await runGeminiTriage({ ...base, github, issueNumber: 568, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check("Proof that's only a link: needs-permission and a note", posted.labels.includes("needs-permission") && posted.comments[0]?.includes("couldn't find the creator's permission"));
  }

  {
    const g = mockGemini({ consent: 0.05, dupYes: [526] });
    const { github, posted } = mockGithub(gt90c, [gt90b]);
    await runGeminiTriage({ ...base, github, issueNumber: 568, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check("Repeat request: points to the original, no permission ask", posted.labels.join() === "possible-duplicate" && posted.comments[0]?.includes("#526") && !posted.comments[0]?.includes("permission"));
  }

  {
    const g = mockGemini({ consent: 0.93 });
    const { github, posted } = mockGithub(spa, []);
    await runGeminiTriage({ ...base, github, issueNumber: 558, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    const dec = g.calls.filter((c) => c.url.endsWith("/decisions")).find((c) => "shows_consent" in c.body.questions)!;
    check("Screenshot proof is uploaded and sent as an image block", dec?.body.input.some((b: any) => b.type === "image" && b.uri.endsWith("/files/abc") && b.mime_type === "image/png"));
    check("Proof showing consent: no label, no comment", posted.labels.length === 0 && posted.comments.length === 0);
  }

  {
    const g = mockGemini({});
    const { github, posted } = mockGithub(vantage, []);
    await runGeminiTriage({ ...base, github, issueNumber: 565, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check("Open-license Sketchfab request: no proof check, nothing posted", posted.comments.length === 0 && !g.calls.some((c) => c.url.endsWith("/decisions") && "shows_consent" in c.body.questions));
  }

  {
    const g = mockGemini({});
    const { github, posted } = mockGithub(refused, []);
    await runGeminiTriage({ ...base, github, issueNumber: 600, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check("Creator said no: needs-permission without asking the model", posted.labels.includes("needs-permission") && posted.comments[0]?.includes("creator said no"));
  }

  {
    const g = mockGemini({ nonEnglish: 0.97 });
    const ruleComment = "<!-- librecorsa-triage:needs-more-info -->\nThanks!\n\n- **Steps to reproduce** — please list the steps.\n\nPlease edit the issue.";
    const { github, posted } = mockGithub(chinese, [], [{ body: ruleComment }]);
    await runGeminiTriage({ ...base, github, issueNumber: 571, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    const c = posted.comments[0] ?? "";
    check("Non-English: translated label and English text in a fence", posted.labels.includes("translated") && c.includes("from Chinese") && c.includes("```text\nAfter importing"));
    check("Rule bot's request repeated in the reporter's language", c.includes("in Chinese:") && c.includes("重现步骤"));
    const gen = g.calls.find((c) => c.url.includes(":generateContent"))!;
    check("Text model call uses gemini-flash-lite-latest", gen.url.includes("/models/gemini-flash-lite-latest:generateContent"));
  }

  {
    const g = mockGemini({ dupYes: [281], nonEnglish: 0.97 });
    const { github, posted } = mockGithub(pitSink, [pitFall], [{ body: `${MARKER}\nearlier` }]);
    await runGeminiTriage({ ...base, github, issueNumber: 282, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check("Already commented: does nothing", g.calls.length === 0 && posted.comments.length === 0);
  }

  for (const [name, issue] of [
    ["Closed issue (rules closed it)", { ...pitSink, state: "closed" }],
    ["Maintainer's issue", { ...pitSink, author_association: "OWNER" }],
    ["Lap report", { ...pitSink, title: "[Lap Issue] Someone · Istanbul" }],
  ] as const) {
    const g = mockGemini({ dupYes: [281] });
    const { github, posted } = mockGithub(issue as Issue, [pitFall]);
    await runGeminiTriage({ ...base, github, issueNumber: 282, fetchImpl: g.fetchImpl as unknown as typeof fetch });
    check(`${name}: skipped`, g.calls.length === 0 && posted.comments.length === 0 && posted.labels.length === 0);
  }

  {
    const g = mockGemini({ dupYes: [281] });
    const { github, posted } = mockGithub(pitSink, [pitFall]);
    const result = await runGeminiTriage({ ...base, github, issueNumber: 282, fetchImpl: g.fetchImpl as unknown as typeof fetch, dryRun: true });
    check("Dry run: finds the duplicate but posts nothing", result?.labels.join() === "possible-duplicate" && posted.comments.length === 0 && posted.labels.length === 0);
  }

  {
    const g = mockGemini({ failDecisions: true });
    const logs: string[] = [];
    const { github, posted } = mockGithub(pitSink, [pitFall]);
    await runGeminiTriage({ ...base, github, issueNumber: 282, fetchImpl: g.fetchImpl as unknown as typeof fetch, log: (m: string) => logs.push(m) });
    check("API errors are logged, nothing posted, no throw", posted.comments.length === 0 && logs.some((l) => l.includes("429")));
  }

  // ---- daily duplicate cleanup
  {
    const day = 86400_000;
    const now = Date.parse("2026-12-20T06:00:00Z");
    const at = (daysAgo: number) => new Date(now - daysAgo * day).toISOString();
    const bot = { type: "Bot", login: "github-actions[bot]" };
    const person = { type: "User", login: "reporter" };
    const flag = (daysAgo: number) => ({ user: bot, created_at: at(daysAgo), body: `${MARKER}\n**This may already be reported.**\n- #281 (closed): Pitstop falling through map\n- #250 (open): x` });
    const threads: Record<number, any[]> = {
      10: [flag(DUPLICATE_GRACE_DAYS + 1)],
      11: [flag(1)],
      12: [flag(5), { user: person, created_at: at(4), body: "No, mine happens on the grid, not in the pits" }],
      13: [{ user: person, created_at: at(9), body: "labelled by hand" }],
      14: [{ user: bot, created_at: at(6), body: "<!-- librecorsa-triage:needs-more-info -->" }, flag(5), { user: bot, created_at: at(4), body: "stale notice" }],
    };
    const closedCalls: any[] = [];
    const commentCalls: any[] = [];
    const listForRepo = Symbol("listForRepo");
    const github = {
      paginate: async (fn: unknown, args: any) =>
        fn === listForRepo ? Object.keys(threads).map((n) => ({ number: Number(n), state: "open" })) : threads[args.issue_number],
      rest: {
        issues: {
          listForRepo,
          listComments: Symbol("listComments"),
          createComment: async (a: any) => commentCalls.push(a),
          update: async (a: any) => {
            if (a.state_reason === "duplicate" && a.issue_number === 14) throw new Error("422 unknown state_reason");
            closedCalls.push(a);
          },
        },
      },
    };
    const dry = await closeStaleDuplicates({ github, owner: "o", repo: "r", now, dryRun: true, log: quiet });
    check("Cleanup dry run lists, closes nothing", dry.map((d: any) => d.number).join() === "10,14" && closedCalls.length === 0 && commentCalls.length === 0);
    const done = await closeStaleDuplicates({ github, owner: "o", repo: "r", now, log: quiet });
    check("Closes after the grace period, pointing at the first match", done.map((d: any) => `${d.number}>${d.original}`).join() === "10>281,14>281" && commentCalls.every((c) => c.body.includes("duplicate of #281")));
    check("Closed as duplicate, falling back to not planned", closedCalls.map((c) => `${c.issue_number}:${c.state_reason}`).join() === "10:duplicate,14:not_planned");
    check("Keeps: too new, reporter replied, labelled by hand", !done.some((d: any) => [11, 12, 13].includes(d.number)));
  }

  // ---- daily: model-only car requests
  {
    const day = 86400_000;
    const now = Date.parse("2026-12-20T06:00:00Z");
    const at = (daysAgo: number) => new Date(now - daysAgo * day).toISOString();
    const bot = { type: "Bot", login: "github-actions[bot]" };
    const asked = (daysAgo: number) => ({ user: bot, created_at: at(daysAgo), body: "<!-- librecorsa-triage:needs-car-files -->\nDo you have physics and sound files?" });
    const reply = (login: string, daysAgo: number, body: string) => ({ user: { type: "User", login }, created_at: at(daysAgo), body });
    const threads: Record<number, { author: string; comments: any[] }> = {
      20: { author: "kid", comments: [asked(4)] },
      21: { author: "kid", comments: [asked(1)] },
      22: { author: "kid", comments: [asked(2), reply("kid", 1, "no i dont have them, only the model")] },
      23: { author: "kid", comments: [asked(2), reply("kid", 1, "yes here https://www.overtake.gg/downloads/rb22.1/ and the modder said ok")] },
      24: { author: "kid", comments: [asked(2), reply("KhazP", 1, "Let me check this one")] },
    };
    const closed: number[] = [];
    const unlabelled: number[] = [];
    const listForRepo = Symbol("listForRepo");
    const github = {
      paginate: async (fn: unknown, args: any) =>
        fn === listForRepo ? Object.entries(threads).map(([n, t]) => ({ number: Number(n), user: { login: t.author } })) : threads[args.issue_number].comments,
      rest: {
        issues: {
          listForRepo,
          listComments: Symbol("listComments"),
          createComment: async () => {},
          update: async (a: any) => closed.push(a.issue_number),
          removeLabel: async (a: any) => unlabelled.push(a.issue_number),
        },
      },
    };
    const gemini = {
      decide: async (input: string) => ({ no_files: { type: "noul", noul: /dont have/.test(input) ? 0.96 : 0.03 } }),
    };
    const result = await closeModelOnlyCars({ github, owner: "o", repo: "r", gemini, now, log: quiet });
    check("Model-only car: closes no reply after 3 days and 'don't have them'", result.join() === "20,22" && closed.join() === "20,22");
    check("Model-only car: a real answer or a maintainer's comment goes to a maintainer", unlabelled.join() === "23,24");
    closed.length = 0;
    unlabelled.length = 0;
    const noKey = await closeModelOnlyCars({ github, owner: "o", repo: "r", now, log: quiet });
    check("Without a Gemini key, replies are left for a maintainer", noKey.join() === "20" && unlabelled.join() === "22,23,24");
  }
}

main().then(() => {
  console.log(failed ? `\n${failed} Gemini issue check(s) failed.` : "\nAll Gemini issue checks passed.");
  if (failed) process.exit(1);
});
