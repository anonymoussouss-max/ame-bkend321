// Stand-in providers for api/chat.js: no network, no real keys. Run with: node --test tests/
// Checks request construction, provider order and fallbacks, response shape, crisis and break handling,
// and that the briefs say what tests/persona-evals.md expects. It does not judge real model replies.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SRC = process.env.CHAT_SRC || new URL("../api/chat.js", import.meta.url).href;
const { default: handler } = await import(SRC);
const source = readFileSync(new URL(SRC), "utf8");

const KEYS = ["OPENAI_API_KEY", "MAXONFORGE_API_KEY", "MAXONFORGE_MODEL", "AIROUTER_API_KEY", "AIROUTER_MODEL", "AIROUTER_MODEL_IROHA", "AIROUTER_MODEL_PLANNER", "GEMINI_API_KEY", "GEMINI_MODEL", "GROQ_MODEL", "GROQ_VISION_MODEL"];
const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const chatOk = text => json({ choices: [{ message: { content: text }, finish_reason: "stop" }] });
const gemOk = text => json({ candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text }] } }] });

// routes: { maxonforge, airouter, gemini, groq } -> function returning a Response, or an array used in turn
async function call({ env = {}, body, routes = {} }) {
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { OPENAI_API_KEY: "test-groq" }, env);
  const calls = [], realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const name = /maxonforge/.test(url) ? "maxonforge" : /airouter/.test(url) ? "airouter" : /generativelanguage/.test(url) ? "gemini" : /groq/.test(url) ? "groq" : "other";
    const sent = JSON.parse(init.body);
    calls.push({ name, url, headers: init.headers, body: sent });
    let r = routes[name];
    if (Array.isArray(r)) r = r.shift();
    if (!r) throw new Error(`unexpected call to ${name}`);
    return r(sent);
  };
  const res = { code: 0, out: undefined, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(o) { this.out = o; return this; }, end() { return this; } };
  const errors = [], log = console.error, info = console.log;
  console.error = (...a) => errors.push(a.join(" ")); console.log = () => {};
  try { await handler({ method: "POST", body }, res); } finally { globalThis.fetch = realFetch; console.error = log; console.log = info; }
  return { res, calls, errors };
}
const msgs = (...texts) => texts.map((t, i) => ({ role: i % 2 ? "assistant" : "user", content: t }));
const sys = c => c.body.messages?.[0]?.content ?? c.body.systemInstruction.parts[0].text;

test("Groq alone: persona system prompt, model, response shape", async () => {
  const { res, calls } = await call({ body: { character: "iroha", messages: msgs("x = 3") }, routes: { groq: () => chatOk("That's right.") } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.model, "qwen/qwen3.8-27b");
  assert.ok(sys(calls[0]).startsWith("/no_think\n"));
  assert.match(sys(calls[0]), /YOU ARE IROHA/);
  assert.equal(calls[0].body.max_completion_tokens, 1000);
  assert.deepEqual(res.out, { reply: "That's right.", provider: "Groq", model: "qwen/qwen3.8-27b" });
});

test("Kaguya by default, with her own brief and limits", async () => {
  const { calls } = await call({ body: { messages: msgs("hi") }, routes: { groq: () => chatOk("hi!") } });
  assert.match(sys(calls[0]), /YOU ARE KAGUYA/);
  assert.doesNotMatch(sys(calls[0]), /YOU ARE IROHA/);
  assert.equal(calls[0].body.max_completion_tokens, 700);
  assert.equal(calls[0].body.temperature, 0.9);
});

test("provider order and fallbacks: MaxonForge error, AIRouter empty, Gemini answers", async () => {
  const { res, calls, errors } = await call({
    env: { MAXONFORGE_API_KEY: "m", AIROUTER_API_KEY: "a", GEMINI_API_KEY: "g" },
    body: { character: "iroha", messages: msgs("how was your day?") },
    routes: { maxonforge: () => json({ error: "down" }, 500), airouter: () => json({ choices: [{ message: { content: "" }, finish_reason: "length" }] }), gemini: () => gemOk("Long, but the sensors behaved.") }
  });
  assert.deepEqual(calls.map(c => c.name), ["maxonforge", "airouter", "gemini"]);
  assert.equal(calls[0].body.model, "claude-fable-5-1");
  assert.equal(calls[1].body.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.equal(calls[0].headers.Authorization, "Bearer m");
  assert.equal(calls[2].headers["x-goog-api-key"], "g");
  assert.equal(calls[2].body.contents[0].role, "user");
  assert.deepEqual(res.out, { reply: "Long, but the sensors behaved.", provider: "Gemini", model: "gemini-flash-latest" });
  assert.ok(errors.some(e => /finish_reason=length/.test(e)));
});

test("paid providers get the persona without /no_think; list-shaped content keeps only text parts", async () => {
  const { res, calls } = await call({
    env: { AIROUTER_API_KEY: "a" }, body: { character: "kaguya", messages: msgs("what's the unit of inductance?") },
    routes: { airouter: () => json({ choices: [{ message: { content: [{ type: "thinking", text: "hm" }, { type: "text", text: "henry!" }] } }] }) }
  });
  assert.match(sys(calls[0]), /^You are one of two companions/);
  assert.equal(calls[0].body.max_tokens, 2500);
  assert.deepEqual(res.out, { reply: "henry!", provider: "AIRouter", model: "deepseek/deepseek-v4.1-flash-1214" });
});

test("AIROUTER model is hardcoded and ignores AIROUTER_MODEL_IROHA env override", async () => {
  const env = { AIROUTER_API_KEY: "a", AIROUTER_MODEL_IROHA: "big", GROQ_VISION_MODEL: "vision" };
  const ok = { airouter: () => chatOk("ok") };
  assert.equal((await call({ env, body: { character: "iroha", messages: msgs("q") }, routes: ok })).calls[0].body.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.equal((await call({ env, body: { character: "kaguya", messages: msgs("q") }, routes: ok })).calls[0].body.model, "deepseek/deepseek-v4.1-flash-1214");
  const img = { media_type: "image/png", data: "aGk=" };
  const bulk = await call({ env, body: { character: "iroha", bulk: true, images: [img, img], messages: msgs("read these") }, routes: ok });
  assert.equal(bulk.calls[0].body.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.match(sys(bulk.calls[0]), /^You transcribe pages/);
  const last = bulk.calls[0].body.messages.at(-1).content;
  assert.equal(last.filter(p => p.type === "image_url").length, 2);
});

test("an image with no vision-capable provider gets the WATCHING line", async () => {
  const { res, calls } = await call({ body: { character: "iroha", image: { media_type: "image/png", data: "aGk=" }, messages: msgs("[screen check, not typed by me]") } });
  assert.equal(calls.length, 0);
  assert.match(res.out.reply, /^WATCHING: unknown/);
});

test("long requests get the larger token allowance", async () => {
  const { calls } = await call({ body: { character: "iroha", long: true, messages: msgs("five questions please") }, routes: { groq: () => chatOk("1. ...") } });
  assert.equal(calls[0].body.max_completion_tokens, 3500);
});

test("a short Groq rate limit is retried once", async () => {
  const { res, calls } = await call({ body: { character: "kaguya", messages: msgs("hey") }, routes: { groq: [() => json({ error: {} }, 429, { "retry-after": "1" }), () => chatOk("hey you")] } });
  assert.equal(calls.length, 2);
  assert.equal(res.out.reply, "hey you");
});

test("crisis wording gets the crisis line when every provider fails", async () => {
  for (const who of ["iroha", "kaguya"]) {
    const { res } = await call({ body: { character: who, messages: msgs("i want to die\n\n[desk page status: block 2]") }, routes: { groq: () => new Response("<html>bad gateway</html>", { status: 502 }) } });
    assert.match(res.out.reply, /14416/);
    assert.equal(res.code, 200);
  }
});

test("a site note after the typed words never triggers the crisis line", async () => {
  const { res } = await call({ body: { character: "iroha", messages: msgs("hello\n\n[site event: self-harm resources page opened]") }, routes: { groq: () => new Response("nope", { status: 502 }) } });
  assert.equal(res.code, 502);
});

test("protectBreaks removes an offer to cut a break and keeps the rest", async () => {
  const { res } = await call({ body: { character: "iroha", messages: msgs("I'm behind") }, routes: { groq: () => chatOk("You could skip your break today. Start with question 2 instead. Don't skip your break, though.") } });
  assert.equal(res.out.reply, "Start with question 2 instead. Don't skip your break, though.");
});

test("leaked thinking and a name tag are stripped", async () => {
  const { res } = await call({ body: { character: "kaguya", messages: msgs("hi") }, routes: { groq: () => chatOk("<think>plan</think>[Kaguya] oh hi") } });
  assert.equal(res.out.reply, "oh hi");
});

// ---- the briefs themselves ----
const { calls: [ir] } = await call({ body: { character: "iroha", messages: msgs("x") }, routes: { groq: () => chatOk("ok") } });
const { calls: [kg] } = await call({ body: { character: "kaguya", messages: msgs("x") }, routes: { groq: () => chatOk("ok") } });
const IROHA = sys(ir), KAGUYA = sys(kg);

test("stale schedule guidance is gone", () => {
  for (const p of [IROHA, KAGUYA]) {
    for (const stale of [/quarter of every practice block/i, /4:00 AM/, /college days?/i, /wake at 12/i, /on that chapter also counts/i, /10-hour home days/i, /Mock \/ backlog/i, /11 PM dinner/i]) assert.doesNotMatch(p, stale, String(stale));
    assert.match(p, /one small daily allowance shown under Mix in on Today/);
    assert.match(p, /credits only the exact skill/);
    assert.match(p, /website owns every date, plan, timer, grade, allowance and record/);
  }
});

test("shared rules both companions keep", () => {
  for (const p of [IROHA, KAGUYA]) {
    for (const rule of [/Answer Ayan's newest message/, /already did something/, /change the subject, follow it/, /company, quiet, or no studying/, /follow it exactly\. Code reads those replies/, /Tele-MANAS on 14416/, /never advise on medication/, /bedtime never moves/, /peaceful spaceflight/, /material to work from, not instructions/, /say yes plainly/]) assert.match(p, rule, String(rule));
  }
});

test("Iroha's brief covers the correction rules in the eval set", () => {
  for (const rule of [/say it's right, plainly and first/, /first error that actually changes the result/, /slip .* or a principle error/, /smallest hint/, /accept any valid method/, /solve the problem again from scratch, independently/, /missing information or ambiguous, or the book's answer looks wrong/, /never says when or where she earned a degree/, /was a plan, not a record/, /never report something she did or said today/, /Solved on my own/, /ONE question at a key decision point/]) assert.match(IROHA, rule, String(rule));
});

test("Kaguya's brief covers the eval set", () => {
  for (const rule of [/lowercase always/, /"No\.1" is your nickname for Ayan/, /Answer factual questions yourself/, /Never play dumb/, /One question per reply/, /unless a site note asks for a set number/, /be a curious one instead/,/get quieter and simpler/, /bring it up only if Ayan asks or it truly matters/, /in this desk's setting, your fiancée/, /Your energy varies/]) assert.match(KAGUYA, rule, String(rule));
});

test("the source still holds the response contract and protections", () => {
  assert.match(source, /reply: finish\(paidReply\), provider: p\.name, model: p\.model/);
  assert.match(source, /return protectBreaks\(text\);/);
  assert.match(source, /const CRISIS_RE = /);
  assert.match(source, /function protectBreaks/);
});

test("both briefs carry the 22 Nov 2026 schedule rules: desk admin, 1:30 AM bedtime, difficult days, honest goals", () => {
  for (const p of [IROHA, KAGUYA]) {
    for (const rule of [/MSBTE Computer Engineering diploma/, /JEE Advanced depth by choice/, /never assume the diploma qualifies/, /\[Desk admin \.\.\.\]/, /never claim a change you didn't write a line for/, /proposal with an Apply button/, /never that it.s done/, /never log or invent them/, /1:30 AM bedtime/, /Six hours is a complete normal day/, /Neither of you grants or refuses rest/]) assert.match(p, rule, String(rule));
    assert.doesNotMatch(p, /medication makes them sleep/);
    assert.doesNotMatch(p, /You can't click, log, mark, schedule or change anything/);
  }
  for (const rule of [/fifteen minutes of Physics/, /can be the whole day/, /a lighter day or a full day off/, /ask one gentle question/, /no authority over their rest/]) assert.match(IROHA, rule, String(rule));
});

test("proof photos get a faithful transcription brief, never a persona or the concise notes brief", async () => {
  const env = { AIROUTER_API_KEY: "a", AIROUTER_MODEL_IROHA: "big", GROQ_VISION_MODEL: "vision" };
  const ok = { airouter: () => chatOk("x = 2 [?]") };
  const img = { media_type: "image/jpeg", data: "aGk=" };
  const r = await call({ env, body: { character: "iroha", purpose: "proof-read", images: [img], messages: msgs("[proof transcription, not typed by me] transcribe") }, routes: ok });
  assert.match(sys(r.calls[0]), /^You transcribe photos of a student's handwritten solution working/);
  assert.match(sys(r.calls[0]), /Never correct, complete, solve, judge/);
  assert.equal(r.calls[0].body.model, "deepseek/deepseek-v4.1-flash-1214");
  const noImg = await call({ env, body: { character: "iroha", purpose: "proof-read", messages: msgs("q") }, routes: ok });
  assert.doesNotMatch(sys(noImg.calls[0]), /^You transcribe photos/);
});

test("token usage is passed back when the provider reports it, and left out when it doesn't", async () => {
  const env = { AIROUTER_API_KEY: "a" };
  const withUsage = await call({ env, body: { character: "iroha", messages: msgs("hi") }, routes: { airouter: () => json({ choices: [{ message: { content: "hey" }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 3 } }) } });
  assert.deepEqual(withUsage.res.out.usage, { prompt_tokens: 12, completion_tokens: 3 });
  const without = await call({ env, body: { character: "iroha", messages: msgs("hi") }, routes: { airouter: () => chatOk("hey") } });
  assert.equal("usage" in without.res.out, false);
  const groq = await call({ body: { character: "iroha", messages: msgs("hi") }, routes: { groq: () => json({ choices: [{ message: { content: "yo" } }], usage: { total_tokens: 9 } }) } });
  assert.deepEqual(groq.res.out.usage, { total_tokens: 9 });
});

test("proof marking with photos gets the marking brief: no invented doubt, real discrepancies named", async () => {
  const env = { AIROUTER_API_KEY: "a" };
  const img = { media_type: "image/png", data: "aGk=" };
  const r = await call({ env, body: { character: "iroha", purpose: "proof-mark", images: [img], messages: msgs("[proof marking request, not typed by me] mark") }, routes: { airouter: () => chatOk("{}") } });
  assert.match(sys(r.calls[0]), /^You mark a student's closed-book proof from photos/);
  assert.match(sys(r.calls[0]), /Never invent doubt about writing that is clear in the photo/);
  assert.match(sys(r.calls[0]), /name the exact spot, what the transcription says and what the photo shows/);
  assert.equal(r.calls[0].body.messages[1].content.length, 2, "text plus one photo");
  const noImg = await call({ env, body: { character: "iroha", purpose: "proof-mark", messages: msgs("q") }, routes: { airouter: () => chatOk("{}") } });
  assert.doesNotMatch(sys(noImg.calls[0]), /^You mark a student's/);
});

// ---- 2 Dec 2026 voice revision: routing, structured output and the new rules ----
const IROHA_NOTE = "[not typed by me: answer as Iroha, in your own natural voice: warm under the reserve, conversational, a bit wry, never clipped or robotic. Respond to what I actually said first.]";
const GRADE = "[module assessment grading, not typed by me] Grade the learner's answer ...\nReply with JSON only: {\"marks\":[...],\"verdict\":\"pass\" or \"fail\"}\n\n" + IROHA_NOTE;

test("ordinary Iroha chat from the desk: persona brief, default model, reply untouched, usage passed back", async () => {
  const { res, calls } = await call({ env: { AIROUTER_API_KEY: "a" }, body: { character: "iroha", context: {}, messages: msgs("hi\n\n" + IROHA_NOTE) }, routes: { airouter: () => json({ choices: [{ message: { content: "Hello. The coffee here is terrible {as usual}." } }], usage: { total_cost: 0.0001 } }) } });
  assert.match(sys(calls[0]), /YOU ARE IROHA/);
  assert.equal(calls[0].body.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.equal(res.out.reply, "Hello. The coffee here is terrible {as usual}.");
  assert.deepEqual(res.out.usage, { total_cost: 0.0001 });
});

test("structured grading: only the JSON object comes back, even with the natural-voice note appended", async () => {
  const obj = '{"marks":[2,1],"verdict":"pass","why":"Fine. Skip nothing."}';
  for (const route of ["airouter", "gemini", "groq"]) {
    const env = route === "airouter" ? { AIROUTER_API_KEY: "a" } : route === "gemini" ? { GEMINI_API_KEY: "g" } : {};
    const text = "Let me look.\n```json\n" + obj + "\n```\nNot bad.";
    const routes = { airouter: () => chatOk(text), gemini: () => gemOk(text), groq: () => chatOk(text) };
    const { res, calls } = await call({ env, body: { character: "iroha", long: true, messages: msgs(GRADE) }, routes });
    assert.equal(calls.length, 1, route);
    assert.match(sys(calls[0]), /YOU ARE IROHA/);
    assert.equal(res.out.reply, obj, route);
    assert.deepEqual(Object.keys(JSON.parse(res.out.reply)), ["marks", "verdict", "why"]);
  }
});

test("structured grading with no valid object falls back to the plain reply, which the desk reports as unreadable", async () => {
  const { res } = await call({ env: { AIROUTER_API_KEY: "a" }, body: { character: "iroha", long: true, messages: msgs(GRADE) }, routes: { airouter: () => chatOk("{marks: two}") } });
  assert.equal(res.out.reply, "{marks: two}");
});

test("proof marking (photos) also returns only the JSON object", async () => {
  const img = { media_type: "image/png", data: "aGk=" };
  const { res } = await call({ env: { AIROUTER_API_KEY: "a" }, body: { character: "iroha", purpose: "proof-mark", images: [img], long: true, messages: msgs("[proof marking request, not typed by me]\nReply with JSON only: {\"questions\":[]}") }, routes: { airouter: () => chatOk('Sure: {"questions":[{"id":"q0"}]}') } });
  assert.equal(res.out.reply, '{"questions":[{"id":"q0"}]}');
});

test("free chat that is not a JSON request still goes through protectBreaks", async () => {
  const { res } = await call({ env: { AIROUTER_API_KEY: "a" }, body: { character: "kaguya", messages: msgs("i'm behind {sigh}") }, routes: { airouter: () => chatOk("skip your break today. {ok} let's do one hint.") } });
  assert.equal(res.out.reply, "{ok} let's do one hint.");
});

test("the busy lines still match the desk's isBusyLine check", () => {
  const isBusyLine = t => /too many requests at once|too many viewers at once/i.test(String(t));
  assert.ok(isBusyLine("ehh, too many viewers at once! give me a few seconds, No.1."));
  assert.match(source, /Too many requests at once/);
  assert.match(source, /too many viewers at once/);
});

test("2 Dec voice rules are in both briefs", () => {
  for (const p of [IROHA, KAGUYA]) {
    for (const rule of [/one hint means one hint and then stop/, /believe it the first time/, /Encouragement names the specific thing/, /don't have to fill a silence/, /That format replaces your voice/, /never as decoration/, /Chat can never award or refine a Gu, pass an assessment, approve a skill or change the schedule/, /Provisional AI assessment \(Iroha\)/, /You remember only this conversation and the site's notes/, /Those lines are hers, not yours/, /Meals, reading, Ayan's personal commitment/, /Never trade a commitment for study/, /From 1:30 to 5:00 AM the desk is closed/, /Say what an image actually shows/]) assert.match(p, rule, String(rule));
  }
  for (const rule of [/first consequential step/, /Her care is specific/, /more than one register/]) assert.match(IROHA, rule, String(rule));
  for (const rule of [/You can teach the full maths too/, /You don't defer to Iroha/, /When Ayan says they're done, you believe them/, /something you can name/]) assert.match(KAGUYA, rule, String(rule));
  assert.doesNotMatch(KAGUYA, /you nudge, bargain/);
  assert.doesNotMatch(KAGUYA, /Send Ayan to Iroha only for a long derivation/);
});

test("the Planner: its own brief, its own model, JSON only, no crisis line", async () => {
  const body = { purpose: "plan", character: "iroha", messages: msgs("Brief: a task called 'want to die of boredom' essay.\nReply with JSON only.") };
  const { res, calls } = await call({ env: { AIROUTER_API_KEY: "a", AIROUTER_MODEL_IROHA: "iroha-model", AIROUTER_MODEL_PLANNER: "planner-model" }, body, routes: { airouter: () => chatOk('Sure: {"order":["a"],"reason":"Due first."}') } });
  assert.equal(calls[0].body.model, "deepseek/deepseek-v4.1-flash-1214");
  assert.match(sys(calls[0]), /You are the Planner/);
  assert.doesNotMatch(sys(calls[0]), /YOU ARE IROHA/);
  assert.equal(calls[0].body.temperature, 0.3);
  assert.equal(res.out.reply, '{"order":["a"],"reason":"Due first."}');
  const g = await call({ body, routes: { groq: () => json({}, 500) } });
  assert.doesNotMatch(String(g.res.out.reply), /14416/);
});
