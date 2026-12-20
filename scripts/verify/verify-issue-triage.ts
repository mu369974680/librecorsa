/**
 * Automated GitHub issue triage rules (`.github/scripts/issue_triage.mjs`):
 * verifies piracy/reupload sites, direct file hosts, commercial 3D stores, game-rip creators,
 * missing links/permissions, and low-effort bug reports against real issue fixtures.
 *
 *   npx tsx scripts/verify/verify-issue-triage.ts
 */
import { triageIssue } from "../../.github/scripts/issue_triage.mjs";
import { findRiskyLinks } from "../../.github/scripts/attachment_guard.mjs";

let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(64)} ${detail}`);
  if (!ok) failed++;
}

// #256 — assettoworld.com + ACC + blank license
const r256 = triageIssue({
  title: "[Track request] Bathurst Mount Panorama",
  labels: ["content-request"],
  body: `### Car or track?\n\nTrack\n\n### What would you like?\n\nBathurst Mount Panorama\n\n### Model link\n\nhttps://www.assettoworld.com/track/bathurst-mount-panorama\n\n### Creator / modder\n\nACC\n\n### License\n\n_No response_\n\n### Permission to use it\n\nThe license allows it`,
});
check("Piracy site (assettoworld.com) auto-closes as not_planned", r256.action === "close" && r256.reason === "piracy" && r256.closeReason === "not_planned", JSON.stringify(r256.reason));

// #216 — assettolab.ru
const r216 = triageIssue({
  title: "[Car request] Genesis GMR-001",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://assettolab.ru/car/genesis-gmr-001-lmh-2/\n\n### Creator / modder\n\nVencialo\n\n### License\n\nOther license\n\n### Permission to use it\n\nThe license allows it`,
});
check("Piracy site (assettolab.ru) auto-closes", r216.action === "close" && r216.reason === "piracy", r216.reason);

// #243 — assettocorsa.club + Not asked yet
const r243 = triageIssue({
  title: "[Track request] Singapore",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://assettocorsa.club/mods/tracks/marina-bay-street-circuit.html\n\n### Creator / modder\n\n_No response_\n\n### License\n\nCC0 / public domain\n\n### Permission to use it\n\nNot asked yet`,
});
check("Reupload site (assettocorsa.club) auto-closes", r243.action === "close" && r243.reason === "piracy", r243.reason);

// Direct file host
const rMega = triageIssue({
  title: "[Car request] Porsche 963",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://mega.nz/file/abcdef123\n\n### Creator / modder\n\nSomeModder\n\n### License\n\nCC BY / CC BY-SA\n\n### Permission to use it\n\nThe license allows it`,
});
check("Direct file host (mega.nz) auto-closes", rMega.action === "close" && rMega.reason === "file-host", rMega.reason);

// Commercial 3D store
const rStore = triageIssue({
  title: "[Car request] Ferrari 296",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://www.turbosquid.com/3d-models/ferrari-123\n\n### Creator / modder\n\nStudio3D\n\n### License\n\nOther license\n\n### Permission to use it\n\nThe license allows it`,
});
check("Commercial 3D store auto-closes", rStore.action === "close" && rStore.reason === "commercial-store", rStore.reason);

// Commercial game as creator on otherwise unknown domain
const rGameCreator = triageIssue({
  title: "[Track request] Spa",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://example.com/spa-track\n\n### Creator / modder\n\nACC\n\n### License\n\nCC BY / CC BY-SA\n\n### Permission to use it\n\nThe license allows it`,
});
check("Commercial game listed as creator auto-closes", rGameCreator.action === "close" && rGameCreator.reason === "blocked-creator", rGameCreator.reason);

// Missing permission / Not asked yet on legit OverTake link
const rNoPerm = triageIssue({
  title: "[Track request] Grobnik",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://www.overtake.gg/downloads/automotodrom-grobnik.4835/\n\n### Creator / modder\n\nModAuthor\n\n### License\n\nCC0 / public domain\n\n### Permission to use it\n\nNot asked yet`,
});
check("OverTake request with 'Not asked yet' auto-closes", rNoPerm.action === "close" && rNoPerm.reason === "needs-permission", rNoPerm.reason);

// Valid OverTake request with written permission & proof stays open
const rValidOvertake = triageIssue({
  title: "[Track request] Grobnik",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://www.overtake.gg/downloads/automotodrom-grobnik.4835/\n\n### Creator / modder\n\nModAuthor\n\n### License\n\nOther license\n\n### Permission to use it\n\nThe creator gave written permission\n\n### Anything else?\n\nAuthor replied yes here: https://www.overtake.gg/threads/12345/`,
});
check("Valid OverTake request with written permission stays open", rValidOvertake.action === "ok", rValidOvertake.reason);

// Valid CC BY request stays open
const rValidCC = triageIssue({
  title: "[Track request] Demo Track",
  labels: ["content-request"],
  body: `### Model link\n\nhttps://sketchfab.com/3d-models/demo-0b1085d93dfa4e81aab2c83c26bf185b\n\n### Creator / modder\n\nMapper\n\n### License\n\nCC BY / CC BY-SA\n\n### Permission to use it\n\nThe license allows it`,
});
check("Valid CC BY request stays open", rValidCC.action === "ok", rValidCC.reason);

// #254 — low-effort bug steps ("i dont knwo")
const r254 = triageIssue({
  title: "[Bug] almost every track pit lane is broken",
  labels: ["bug"],
  body: `### What happened?\n\nalmost every track pit lane is broken either i sink in or blocked\n\n### Steps to reproduce\n\ni dont knwo`,
});
check("Low-effort bug steps ('i dont knwo') flagged needs-more-info", r254.action === "needs_more_info" && r254.addLabels.includes("needs-more-info"), r254.action);

// #226 — steps copied verbatim from What happened
const r226 = triageIssue({
  title: "[Bug] Critical issue all lap times in leaderboard missing from all tracks",
  labels: ["bug"],
  body: `### What happened?\n\nCritical issue all lap times in leaderboard missing from all tracks\n\n### Steps to reproduce\n\nCritical issue all lap times in leaderboard missing from all tracks`,
});
check("Bug with copy-pasted steps flagged needs-more-info", r226.action === "needs_more_info", r226.action);

// Good bug report passes
const rGoodBug = triageIssue({
  title: "[Bug] Car falls through floor in Chang pit lane",
  labels: ["bug"],
  body: `### What happened?\n\nDriving into the left pit boxes at Chang drops the car through the floor and respawns it on track.\n\n### Steps to reproduce\n\n1. Load Chang International Circuit GP in LC25\n2. Enter pit lane and steer left into box 1`,
});
check("Detailed bug report stays clean", rGoodBug.action === "ok", rGoodBug.reason);

// Maintainer issues are always untouched
const rOwner = triageIssue({
  title: "Announcement for Roadmap",
  labels: ["bug", "content-request"],
  authorAssociation: "OWNER",
  body: "Short post",
});
check("Maintainer issues are exempt", rOwner.action === "ok" && rOwner.reason === "maintainer", rOwner.reason);

// --- Comment sanitization regression tests ---
const inertUrl = "https://example.invalid/inert-marker.exe";
const rBreakout = triageIssue({
  title: "[Car request] Inert verification test",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Model link", "", "https://example.invalid/model", "",
    "### Creator / modder", "", "IndependentModder", "",
    "### License", "", `Custom\`) — [inert-link](${inertUrl}) (\``, "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
const breakoutDetailLine = (rBreakout.comment ?? "").split("\n").find((l) => l.includes("the license field")) ?? "";
check(
  "Backtick breakout in License still closes as needs-permission without live link or risky URL",
  rBreakout.action === "close" &&
    rBreakout.reason === "needs-permission" &&
    !rBreakout.comment?.includes(`[inert-link](${inertUrl})`) &&
    !breakoutDetailLine.includes("](") &&
    (breakoutDetailLine.match(/`/g) ?? []).length === 2 &&
    findRiskyLinks(rBreakout.comment ?? "").length === 0,
  JSON.stringify(breakoutDetailLine),
);

const rInjection = triageIssue({
  title: "[Car request] Injection test",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Model link", "", "https://example.invalid/model", "",
    "### Creator / modder", "", "IndependentModder", "",
    "### License", "", `Proprietary\n\n@maintainer <a href="${inertUrl}">click</a> ${inertUrl} #123`, "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
const injectionDetailLine = (rInjection.comment ?? "").split("\n").find((l) => l.includes("the license field")) ?? "";
check(
  "Newlines, bare URLs, HTML tags, and @mentions in License are sanitized",
  rInjection.action === "close" &&
    rInjection.reason === "needs-permission" &&
    !rInjection.comment?.includes("@maintainer") &&
    !rInjection.comment?.includes("<a ") &&
    !rInjection.comment?.includes("#123") &&
    !rInjection.comment?.includes("https://") &&
    (injectionDetailLine.match(/`/g) ?? []).length === 2 &&
    findRiskyLinks(rInjection.comment ?? "").length === 0 &&
    (rInjection.comment ?? "").split("\n").length === (rBreakout.comment ?? "").split("\n").length,
  JSON.stringify(injectionDetailLine),
);

const rEmptyLicense = triageIssue({
  title: "[Car request] Empty license test",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Model link", "", "https://example.invalid/model", "",
    "### Creator / modder", "", "IndependentModder", "",
    "### License", "", "   \n\t  ", "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
check(
  "Whitespace-only License falls back to `empty`",
  rEmptyLicense.action === "close" &&
    rEmptyLicense.reason === "needs-permission" &&
    Boolean(rEmptyLicense.comment?.includes("(`empty`)")),
  JSON.stringify(rEmptyLicense.comment?.split("\n")[2]),
);

const rReadableLicense = triageIssue({
  title: "[Car request] Readable license test",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Model link", "", "https://example.invalid/model", "",
    "### Creator / modder", "", "IndependentModder", "",
    "### License", "", "All rights reserved", "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
check(
  "Legitimate non-open License remains readable in comment",
  rReadableLicense.action === "close" &&
    rReadableLicense.reason === "needs-permission" &&
    Boolean(rReadableLicense.comment?.includes("(`All rights reserved`)")),
  JSON.stringify(rReadableLicense.comment?.split("\n")[2]),
);

const rCustomParenLicense = triageIssue({
  title: "[Car request] Custom license with parens",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Model link", "", "https://example.invalid/model", "",
    "### Creator / modder", "", "IndependentModder", "",
    "### License", "", "Custom (non-commercial)", "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
check(
  "Custom (non-commercial) License stays readable without parentheses",
  rCustomParenLicense.action === "close" &&
    rCustomParenLicense.reason === "needs-permission" &&
    Boolean(rCustomParenLicense.comment?.includes("(`Custom non-commercial`)")),
  JSON.stringify(rCustomParenLicense.comment?.split("\n")[2]),
);

for (const [license, shown] of [
  ["Все права защищены", "Все права защищены"],
  ["保留所有权利", "保留所有权利"],
  ["Licence personnalisée", "Licence personnalisée"],
  ["Tüm hakları saklıdır ＠someone", "Tüm hakları saklıdır someone"],
] as const) {
  const r = triageIssue({
    title: "[Car request] Non-English license test",
    labels: ["content-request"],
    authorAssociation: "NONE",
    body: [
      "### Model link", "", "https://example.invalid/model", "",
      "### Creator / modder", "", "IndependentModder", "",
      "### License", "", license, "",
      "### Permission to use it", "", "The license allows it",
    ].join("\n"),
  });
  check(
    `Non-English License "${license}" stays readable`,
    r.action === "close" && r.reason === "needs-permission" && Boolean(r.comment?.includes(`(\`${shown}\`)`)),
    JSON.stringify(r.comment?.split("\n")[2]),
  );
}

const rLongLicense = triageIssue({
  title: "[Car request] Long license test",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Model link", "", "https://example.invalid/model", "",
    "### Creator / modder", "", "IndependentModder", "",
    "### License", "", "A".repeat(200), "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
const longLicenseMatch = (rLongLicense.comment ?? "").match(/\(`([^`]+)`\)/);
check(
  "Overlong License is capped at 80 characters",
  rLongLicense.action === "close" &&
    rLongLicense.reason === "needs-permission" &&
    Boolean(longLicenseMatch && longLicenseMatch[1].length === 80),
  String(longLicenseMatch?.[1].length ?? "no match"),
);

const rMultilineCreator = triageIssue({
  title: "[Track request] Spa",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Model link", "", "https://example.invalid/spa-track", "",
    "### Creator / modder", "", "(Assetto\n\nCorsa)", "",
    "### License", "", "CC BY / CC BY-SA", "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
const creatorDetailLine = (rMultilineCreator.comment ?? "").split("\n").find((l) => l.includes("eligible independent modder")) ?? "";
check(
  "Blocked creator with newlines/punctuation is sanitized in comment",
  rMultilineCreator.action === "close" &&
    rMultilineCreator.reason === "blocked-creator" &&
    creatorDetailLine.startsWith("`Assetto Corsa` isn't") &&
    (creatorDetailLine.match(/`/g) ?? []).length === 2 &&
    findRiskyLinks(rMultilineCreator.comment ?? "").length === 0,
  JSON.stringify(creatorDetailLine),
);

// #601: a car from Sketchfab, open license, "they said no" from sim modders
const r601 = triageIssue({
  title: "[Car request] RB22 2026",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Car or track?", "", "Car", "",
    "### Model link", "", "https://sketchfab.com/3d-models/2026-redbull-rb22-0a3d24a58e0549d591a5a48c22eec383", "",
    "### Asked the modders?", "", "Yes, they said no", "",
    "### Creator / modder", "", "Some Modeller", "",
    "### License", "", "CC BY-NC / CC BY-NC-SA", "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
check("Sketchfab car: asks for physics and sound files, stays open", r601.action === "needs_more_info" && r601.reason === "model-only-car" && r601.addLabels.join() === "needs-car-files" && (r601.comment ?? "").includes("engine sounds"), r601.reason);
const r601NoPerm = triageIssue({
  title: "[Car request] RB22 2026",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: "### Car or track?\n\nCar\n\n### Model link\n\nhttps://sketchfab.com/3d-models/x-0a3d24a58e0549d591a5a48c22eec383\n\n### Creator / modder\n\nSomeone\n\n### License\n\nDon't know\n\n### Permission to use it\n\nNot asked yet",
});
check("Sketchfab car without permission still closes for permission first", r601NoPerm.action === "close" && r601NoPerm.reason === "needs-permission", r601NoPerm.reason);
check("Model-only car comment has no risky links", findRiskyLinks(r601.comment ?? "").length === 0);

const rSkfbTrack = triageIssue({
  title: "[Track request] Some circuit",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Car or track?", "", "Track", "",
    "### Model link", "", "https://sketchfab.com/3d-models/some-circuit-0123456789abcdef0123456789abcdef", "",
    "### Asked the modders?", "", "Yes, they said no", "",
    "### Creator / modder", "", "Some Modeller", "",
    "### License", "", "CC BY / CC BY-SA", "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
check("Sketchfab circuit stays open (last resort for circuits)", rSkfbTrack.action === "ok", rSkfbTrack.reason);

const rBanned = triageIssue({
  title: "[Track request] Somewhere",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: [
    "### Car or track?", "", "Track", "",
    "### Model link", "", "https://www.overtake.gg/downloads/somewhere.123/", "",
    "### Creator / modder", "", "Dave Love SkechTab", "",
    "### License", "", "CC BY / CC BY-SA", "",
    "### Permission to use it", "", "The license allows it",
  ].join("\n"),
});
check("Banned creator named within the creator field closes", rBanned.action === "close" && rBanned.reason === "banned-creator", rBanned.reason);
const rNotBanned = triageIssue({
  title: "[Car request] X",
  labels: ["content-request"],
  authorAssociation: "NONE",
  body: "### Car or track?\n\nCar\n\n### Model link\n\nhttps://www.overtake.gg/downloads/x.1/\n\n### Creator / modder\n\nDavelovely\n\n### License\n\nCC BY / CC BY-SA\n\n### Permission to use it\n\nThe license allows it",
});
check("A name that only contains the banned one isn't matched", rNotBanned.action === "ok", rNotBanned.reason);

console.log(failed ? `\n${failed} issue triage check(s) failed.` : "\nAll issue triage checks passed.");
if (failed) process.exit(1);
