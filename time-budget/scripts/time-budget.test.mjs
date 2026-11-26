// time-budget 插件的测试。数据目录指向临时目录，不碰真实状态。
//   直接跑：     node scripts/time-budget.test.mjs
//   经启动脚本： node scripts/time-budget.test.mjs --launcher   （模拟 ZCode 用 cmd / sh 执行 hooks.json 里的命令）
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = join(ROOT, "hooks", "time-budget.mjs");
const LAUNCHER = join(ROOT, "hooks", "run-hook.cmd");
const WIN = process.platform === "win32";
const SID = "sess_test01";
let pass = 0;
let fail = 0;
let skipped = 0;

function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log("  ok   " + name);
  } else {
    fail++;
    console.log("  FAIL " + name + (detail ? "  -> " + detail : ""));
  }
}
const skip = (name, why) => {
  skipped++;
  console.log("  skip " + name + "  (" + why + ")");
};
const tmp = () => mkdtempSync(join(tmpdir(), "tb-"));
const drop = (dir) => rmSync(dir, { recursive: true, force: true });
const parse = (res) => (res.out ? JSON.parse(res.out).hookSpecificOutput : null);
const ctx = (res) => parse(res)?.additionalContext ?? null;
const stateOf = (dir, sid = SID) => JSON.parse(readFileSync(join(dir, `${sid}.json`), "utf8"));
const promptInput = (prompt, sid = SID) => ({ hook_event_name: "UserPromptSubmit", session_id: sid, sessionId: sid, prompt, cwd: "C:/x" });
const toolInput = (sid = SID) => ({ hook_event_name: "PostToolUse", session_id: sid, sessionId: sid, tool_name: "Read", tool_use_id: "tu_1" });

/** 直接用 node 跑脚本：验证逻辑本身 */
function run(mode, input, dir, env = {}) {
  const r = spawnSync(process.execPath, [HOOK, mode], {
    input: input === undefined ? undefined : JSON.stringify(input ?? {}),
    env: { ...process.env, TIME_BUDGET_STATE_DIR: dir, ...env },
    encoding: "utf8",
  });
  return { out: r.stdout, err: r.stderr, code: r.status };
}

// ---------- 启动脚本相关：照 ZCode 的做法，从 hooks.json 取出命令串、展开变量后交给 shell ----------

const hooksJson = JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8"));
const commandFor = (event) => hooksJson.hooks[event][0].hooks[0].command.replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, ROOT);

/**
 * Windows 默认 shell（cmd）执行，相当于 ZCode 在 Windows 上跑 command 类型 hook。
 * 命令串原样写进批处理文件再执行：node 直接传参会替 cmd 加转义引号，和 ZCode 实际执行时不一致。
 */
const CMD_DIR = WIN ? mkdtempSync(join(tmpdir(), "tb-cmd-")) : null;
let cmdSeq = 0;
function viaCmd(command, input, dir, env = {}) {
  const file = join(CMD_DIR, `hook-${cmdSeq++}.cmd`);
  writeFileSync(file, `@echo off\r\n${command}\r\n`);
  const r = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", file], {
    input: JSON.stringify(input ?? {}),
    env: { ...process.env, TIME_BUDGET_STATE_DIR: dir, ...env },
    encoding: "utf8",
  });
  return { out: r.stdout, err: r.stderr, code: r.status };
}

/** sh 的绝对路径：换 PATH 之后仍然启动得了它 */
const SH_PATH = WIN ? spawnSync("where", ["sh"], { encoding: "utf8" }).stdout?.split(String.fromCharCode(10)).map((l) => l.trim()).find((l) => /sh[.]exe$/i.test(l)) : "sh";
const hasSh = () => Boolean(SH_PATH) && spawnSync(SH_PATH, ["-c", "exit 0"]).error === undefined;

/** sh 执行，相当于 macOS / Linux（或 Git Bash 兜底） */
function viaSh(event, input, dir, env = {}) {
  const r = spawnSync(SH_PATH ?? "sh", ["-c", commandFor(event)], {
    input: JSON.stringify(input ?? {}),
    env: { ...process.env, TIME_BUDGET_STATE_DIR: dir, ...env },
    encoding: "utf8",
  });
  if (r.error?.code === "ENOENT") return null;
  return { out: r.stdout, err: r.stderr, code: r.status };
}

// 只留系统目录的 PATH：没有 node，也没有 Git 的 sh，模拟"这台机器没装 Node"的环境
const BARE_PATH = WIN ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` : "/usr/bin:/bin";
// PATH 里只留 sh 自己的目录和系统目录：有 sh、没有 node
const SH_ONLY_PATH = WIN ? `${dirname(SH_PATH ?? ".")};${BARE_PATH}` : "/nonexistent";
const ZCODE_EXE = WIN && join(process.env.LOCALAPPDATA ?? "", "Programs", "ZCode", "ZCode.exe");
const hasZCode = WIN && existsSync(ZCODE_EXE);

// ======================================================================

console.log("A. 预算推断");
{
  const dir = tmp();
  const cases = [
    ["这个函数是做什么的", "fast", 120],
    ["简单说下这段代码干嘛的", "fast", 120],
    ["快速帮我改下这个变量名", "fast", 120],
    ["帮我把登录接口加上 token 刷新", "normal", 480],
    ["简单设计一个登录页", "normal", 480],
    ["彻底重构这个模块的架构", "deep", 2400],
    ["把整个项目仔细排查一遍内存泄漏", "deep", 2400],
    ["限时 5 分钟，把报错修掉", "explicit", 300],
    ["给你半小时", "explicit", 1800],
    ["最多 2h 内搞定", "explicit", 7200],
    ["控制在 45 秒内", "explicit", 45],
    ["深入排查，限时 3 分钟", "explicit", 180],
    ["x".repeat(3500), "deep", 2400],
    ["把超时上限改成 10 秒", "normal", 480],
    ["GLM-5.4 的上下文窗口多大", "fast", 120],
    ["这两个有什么区别", "fast", 120],
    ["这里会不会有内存泄漏？", "fast", 120],
    ["这个报错怎么解决？", "normal", 480],
    ["帮我看下这个报错", "normal", 480],
    ["好", "normal", 480],
    ["简单解释一下这段代码的作用，" + "补充说明。".repeat(200), "normal", 480],
    // 以疑问句提出的开发请求：不能因为带问号就算轻量
    ["做成 zcode 插件可以吗？", "normal", 480],
    ["能帮我写成插件吗", "normal", 480],
    ["这个能不能改成异步的", "normal", 480],
    ["你能做什么", "fast", 120],
    ["这个函数是做什么的？", "fast", 120],
  ];
  for (const [prompt, level, sec] of cases) {
    const res = run("prompt", promptInput(prompt), dir);
    const st = stateOf(dir);
    check(`${JSON.stringify(prompt.slice(0, 16))} -> ${level}/${sec}s`, st.level === level && st.budgetSec === sec && !!ctx(res) && res.code === 0, `got ${st.level}/${st.budgetSec} code=${res.code} err=${res.err}`);
  }
  console.log("       " + ctx(run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir)));
  console.log("       " + ctx(run("prompt", promptInput("做成 zcode 插件可以吗？"), dir)));
  drop(dir);
}

console.log("B. 续接消息沿用上一轮预算");
{
  const dir = tmp();
  run("prompt", promptInput("彻底重构这个模块的架构"), dir);
  const before = stateOf(dir);
  run("prompt", promptInput("继续"), dir);
  const after = stateOf(dir);
  check("“继续”沿用 deep/2400s 且重新计时", after.budgetSec === 2400 && after.level === "deep" && after.start >= before.start, JSON.stringify(after));
  check("新一轮清掉上一轮的计数", !existsSync(join(dir, `${SID}.calls`)));
  drop(dir);
}

console.log("C. 工具调用后的节点提醒（normal 档 8 分钟）");
{
  const dir = tmp();
  check("没有本轮状态时静默放行", (() => { const r = run("tool", toolInput(), dir); return r.out === "" && r.code === 0; })());
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  const file = join(dir, `${SID}.json`);
  const setStart = (secAgo) => writeFileSync(file, JSON.stringify({ start: Date.now() - secAgo * 1000, budgetSec: 480, level: "normal" }));

  check("前 19 次调用不提醒", Array.from({ length: 19 }, () => ctx(run("tool", toolInput(), dir))).every((n) => n === null));
  const hit20 = ctx(run("tool", toolInput(), dir));
  check("第 20 次调用触发调用次数提醒", /工具调用已达 20 次/.test(hit20 ?? ""), hit20);
  check("第 21 次不重复", ctx(run("tool", toolInput(), dir)) === null);

  const at = (secAgo, re, name) => {
    setStart(secAgo);
    const first = ctx(run("tool", toolInput(), dir));
    check(name, re.test(first ?? "") && ctx(run("tool", toolInput(), dir)) === null, first);
    if (first) console.log("       " + first);
  };
  at(300, /过半/, "5 分钟：过半提醒一次");
  at(510, /到点/, "8.5 分钟：到点提醒一次");
  at(750, /超出 50%/, "12.5 分钟：超出 50% 提醒一次");
  at(1020, /超出 100%/, "17 分钟：超出 100% 提醒一次");
  at(1500, /超出 200%/, "25 分钟：超出 200% 提醒一次");
  check("calls 日志行数 = 实际调用次数（31）", readFileSync(join(dir, `${SID}.calls`), "utf8").split("\n").length - 1 === 31);

  let notes = readFileSync(join(dir, `${SID}.notes`), "utf8").split("\n").length - 1;
  for (let k = 4; k < 12 && notes < 12; k++) {
    setStart(480 * k + 60);
    if (ctx(run("tool", toolInput(), dir))) notes++;
  }
  check(`提醒总数封顶 12 次（当前 ${notes}）`, notes === 12);
  writeFileSync(join(dir, `${SID}.calls`), "x\n".repeat(79));
  check("达到上限后调用次数节点也不再提醒", ctx(run("tool", toolInput(), dir)) === null);
  drop(dir);
}

console.log("D. 调用次数节点随预算伸缩");
{
  for (const [prompt, marks] of [["快速看一眼", [8, 16]], ["帮我把登录接口加上 token 刷新", [20, 40]], ["彻底重构这个模块的架构", [60, 120]]]) {
    const dir = tmp();
    run("prompt", promptInput(prompt), dir);
    const seen = [];
    for (let i = 1; i <= marks[1]; i++) {
      const n = ctx(run("tool", toolInput(), dir));
      if (n) seen.push(Number((n.match(/已达 (\d+) 次/) ?? [])[1]));
    }
    check(`${JSON.stringify(prompt)} -> 节点 ${marks}`, JSON.stringify(seen) === JSON.stringify(marks), JSON.stringify(seen));
    drop(dir);
  }
}

console.log("E. 并发调用不会重复提醒");
{
  const dir = tmp();
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  writeFileSync(join(dir, `${SID}.calls`), "0\n".repeat(12));
  const results = await Promise.all(Array.from({ length: 16 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, "tool"], { env: { ...process.env, TIME_BUDGET_STATE_DIR: dir } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ out, code }));
    child.stdin.end(JSON.stringify(toolInput()));
  })));
  const lines = readFileSync(join(dir, `${SID}.calls`), "utf8").split("\n").length - 1;
  check("16 个并发进程跨过第 20 次：只提醒 1 次", results.filter((r) => r.out).length === 1);
  check("计数不丢：12 + 16 = 28", lines === 28, `lines=${lines}`);
  check("全部退出码为 0", results.every((r) => r.code === 0));
  drop(dir);
}

console.log("F. 输出格式");
{
  const dir = tmp();
  const res = run("prompt", promptInput('把 "标题" 改成「你好」\n第二行 🎉'), dir);
  const parsed = JSON.parse(res.out);
  check("顶层只有 hookSpecificOutput", JSON.stringify(Object.keys(parsed)) === '["hookSpecificOutput"]');
  check("内部只有 hookEventName + additionalContext", JSON.stringify(Object.keys(parsed.hookSpecificOutput).sort()) === '["additionalContext","hookEventName"]');
  check("事件名、类型正确", parsed.hookSpecificOutput.hookEventName === "UserPromptSubmit" && typeof parsed.hookSpecificOutput.additionalContext === "string");
  check("输出为纯 ASCII", /^[\x00-\x7f]*$/.test(res.out));
  check("中文、引号、换行、emoji 都正确还原", parsed.hookSpecificOutput.additionalContext.startsWith("[时间预算] 现在 ") && !parsed.hookSpecificOutput.additionalContext.includes("undefined"));
  check("stderr 为空、退出码 0", res.err === "" && res.code === 0, `code=${res.code} err=${res.err}`);
  writeFileSync(join(dir, `${SID}.calls`), "0\n".repeat(19));
  const tool = run("tool", toolInput(), dir);
  check("PostToolUse 的事件名正确、纯 ASCII", parse(tool).hookEventName === "PostToolUse" && /^[\x00-\x7f]*$/.test(tool.out));
  const quiet = run("tool", toolInput(), dir);
  check("无需提醒时输出为空且退出码 0", quiet.out === "" && quiet.code === 0);
  drop(dir);
}

console.log("G. 节奏规则注入（rules 模式）");
{
  const dir = tmp();
  const res = run("rules", undefined, dir);
  const out = parse(res);
  check("事件名为 SessionStart", out?.hookEventName === "SessionStart");
  const text = out.additionalContext;
  check("包含节奏规则和时间预算两节", text.includes("# 节奏：") && text.includes("# 时间预算"));
  check("预算占位符已换成默认值", text.includes("约 2 分钟") && text.includes("约 8 分钟") && text.includes("约 40 分钟") && !text.includes("{{"));
  console.log("       规则文本 " + text.length + " 字符");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ budgetMin: { fast: 3, deep: 90 } }));
  const custom = parse(run("rules", undefined, dir)).additionalContext;
  check("改了配置后规则文本里的数字跟着变", custom.includes("约 3 分钟") && custom.includes("约 1 小时 30 分") && custom.includes("约 8 分钟"));
  drop(dir);
}

console.log("H. config.json 覆盖默认配置");
{
  const dir = tmp();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ budgetMin: { normal: 3 }, maxNotes: 1 }));
  const res = run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  check("normal 档改为 3 分钟", stateOf(dir).budgetSec === 180 && /约 3 分钟/.test(ctx(res)));
  writeFileSync(join(dir, `${SID}.calls`), "0\n".repeat(19));
  check("maxNotes = 1：第一次节点照常提醒", /工具调用已达 20 次/.test(ctx(run("tool", toolInput(), dir)) ?? ""));
  writeFileSync(join(dir, `${SID}.calls`), "0\n".repeat(39));
  check("maxNotes = 1：之后不再提醒", ctx(run("tool", toolInput(), dir)) === null);
  writeFileSync(join(dir, "config.json"), "garbage{");
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  check("config.json 损坏时回退默认值", stateOf(dir).budgetSec === 480);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ budgetMin: { normal: -5, fast: "x" }, maxNotes: "many" }));
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  check("非法配置项被忽略", stateOf(dir).budgetSec === 480);
  drop(dir);
}

console.log("I. 数据目录的选择");
{
  const dir = tmp();
  const pluginData = tmp();
  const res = run("prompt", promptInput("快速看一眼"), dir, { ZCODE_PLUGIN_DATA: pluginData, CLAUDE_PLUGIN_DATA: "C:/should-not-be-used" });
  check("指定 TIME_BUDGET_STATE_DIR 时以它为准", !!ctx(res) && existsSync(join(dir, `${SID}.json`)) && !existsSync(join(pluginData, "time-budget")));
  // 不给 TIME_BUDGET_STATE_DIR：应当落到插件数据目录的 time-budget 子目录
  const env = { ...process.env, ZCODE_PLUGIN_DATA: pluginData, CLAUDE_PLUGIN_DATA: "C:/should-not-be-used" };
  delete env.TIME_BUDGET_STATE_DIR;
  const res2 = spawnSync(process.execPath, [HOOK, "prompt"], { input: JSON.stringify(promptInput("快速看一眼", "s_plugin")), env, encoding: "utf8" });
  check("否则落在插件数据目录的 time-budget 子目录", res2.status === 0 && existsSync(join(pluginData, "time-budget", "s_plugin.json")), res2.stderr);
  const env2 = { ...process.env };
  delete env2.TIME_BUDGET_STATE_DIR;
  delete env2.ZCODE_PLUGIN_DATA;
  delete env2.CLAUDE_PLUGIN_DATA;
  const res3 = spawnSync(process.execPath, [HOOK, "doctor"], { env: { ...env2, TIME_BUDGET_STATE_DIR: join(dir, "doc") }, encoding: "utf8" });
  check("doctor 报告的数据目录与实际一致", res3.stdout.includes(join(dir, "doc")));
  rmSync(pluginData, { recursive: true, force: true });
  drop(dir);
}

console.log("J. 手动自检（doctor 模式）");
{
  const dir = tmp();
  const res = run("doctor", undefined, dir);
  check("退出码 0、输出可读", res.code === 0 && res.out.includes("自检：通过"), res.out + res.err);
  check("列出了运行时、数据目录、生效配置", ["运行时：", "数据目录：", "数据目录可写：是", "生效配置：", "节奏规则文件：存在"].every((k) => res.out.includes(k)));
  console.log(res.out.trimEnd().split("\n").map((l) => "       " + l).join("\n"));
  drop(dir);
}

console.log("K. 健壮性");
{
  const dir = tmp();
  for (const [name, mode, raw] of [["stdin 为空", "prompt", ""], ["stdin 非法 JSON", "prompt", "not json{"], ["stdin 是数组", "tool", "[1,2]"]]) {
    const r = spawnSync(process.execPath, [HOOK, mode], { input: raw, env: { ...process.env, TIME_BUDGET_STATE_DIR: dir }, encoding: "utf8" });
    check(`${name}：不崩溃`, r.status === 0 && r.stderr === "", `code=${r.status} err=${r.stderr}`);
  }
  const noArg = spawnSync(process.execPath, [HOOK], { input: "{}", encoding: "utf8" });
  check("不带参数：静默退出", noArg.status === 0 && noArg.stdout === "");
  check("tool 在数据目录不存在时静默", run("tool", toolInput(), join(dir, "nope")).code === 0);
  writeFileSync(join(dir, `${SID}.json`), "garbage");
  check("状态文件损坏时 tool 静默", run("tool", toolInput(), dir).out === "");
  const old = join(dir, "stale.json");
  writeFileSync(old, "{}");
  utimesSync(old, new Date(Date.now() - 48 * 3600 * 1000), new Date(Date.now() - 48 * 3600 * 1000));
  run("prompt", promptInput("快速看一眼", "s2"), dir);
  check("48 小时前的状态被清理", !existsSync(old) && existsSync(join(dir, "s2.json")));
  const weird = run("prompt", promptInput("快速看一眼", "a/b\\c:d*e"), dir);
  check("session id 里的非法字符被替换", readdirSync(dir).includes("a_b_c_d_e.json") && weird.code === 0, readdirSync(dir).join(" "));
  drop(dir);
}

// ---------- 经启动脚本：这才是安装后真实走的路径 ----------
if (process.argv.includes("--launcher")) {
  console.log("L. 启动脚本：hooks.json 里的命令在 Windows cmd 下可用");
  if (!WIN) {
    skip("cmd 路径", "非 Windows");
  } else {
    const dir = tmp();
    const res = viaCmd(commandFor("UserPromptSubmit"), promptInput("做成 zcode 插件可以吗？"), dir);
    check("完整 PATH：cmd 执行命令串，输出正确", /本轮预算约 8 分钟/.test(ctx(res) ?? ""), `code=${res.code} out=${res.out.slice(0, 200)} err=${res.err.slice(0, 300)}`);
    const tool = viaCmd(commandFor("PostToolUse"), toolInput(), dir);
    check("PostToolUse 经启动脚本被执行并计数", tool.code === 0 && readFileSync(join(dir, `${SID}.calls`), "utf8").split("\n").length - 1 === 1, `code=${tool.code} err=${tool.err.slice(0, 300)}`);
    const rules = viaCmd(commandFor("SessionStart"), {}, dir);
    check("SessionStart 注入规则", parse(rules)?.hookEventName === "SessionStart", `code=${rules.code} err=${rules.err.slice(0, 300)}`);
    drop(dir);
  }

  console.log("M. 启动脚本：这台机器没装 Node 时");
  if (!WIN) {
    skip("ZCode 自带运行时回退", "仅 Windows 实现");
  } else if (!hasZCode) {
    skip("ZCode 自带运行时回退", `默认位置没有 ZCode.exe（${ZCODE_EXE}）`);
  } else {
    const dir = tmp();
    const res = viaCmd(commandFor("UserPromptSubmit"), promptInput("帮我把登录接口加上 token 刷新"), dir, { PATH: BARE_PATH });
    check("精简 PATH（无 node、无 sh）下回退到 ZCode 自带运行时", /本轮预算约 8 分钟/.test(ctx(res) ?? ""), `code=${res.code} out=${res.out.slice(0, 200)} err=${res.err.slice(0, 300)}`);
    const doctor = viaCmd(`"${LAUNCHER}" doctor`, {}, dir, { PATH: BARE_PATH });
    check("doctor 标明用的是 ZCode 自带运行时", doctor.out.includes("（ZCode 自带运行时）") && doctor.out.includes("自检：通过"), doctor.out + doctor.err);
    const off = viaCmd(commandFor("UserPromptSubmit"), promptInput("帮我把登录接口加上 token 刷新", "s_off"), dir, { PATH: BARE_PATH, ZCODE_TIME_BUDGET_NO_BUNDLED: "1" });
    check("设置 ZCODE_TIME_BUDGET_NO_BUNDLED 后跳过自带运行时并静默退出", off.out === "" && off.code === 0 && !existsSync(join(dir, "s_off.json")), `code=${off.code}`);
    drop(dir);
  }

  console.log("N. 启动脚本：找不到任何运行时时不阻塞");
  {
    const dir = tmp();
    const res = viaCmd(commandFor("UserPromptSubmit"), promptInput("快速看一眼"), dir, { PATH: BARE_PATH, ZCODE_TIME_BUDGET_NO_BUNDLED: "1" });
    check("cmd：无输出、退出码 0、不写状态", WIN && res.out === "" && res.code === 0 && !existsSync(join(dir, `${SID}.json`)), `code=${res.code} out=${res.out}`);
    drop(dir);
  }

  console.log("O. 启动脚本：ZCODE_TIME_BUDGET_NODE 指定运行时");
  if (!WIN) {
    skip("cmd 下的显式指定", "非 Windows");
  } else {
    const dir = tmp();
    const good = viaCmd(commandFor("UserPromptSubmit"), promptInput("快速看一眼"), dir, { ZCODE_TIME_BUDGET_NODE: process.execPath, PATH: BARE_PATH });
    check("指定有效路径时用它", /本轮预算约 2 分钟/.test(ctx(good) ?? ""), `code=${good.code} out=${good.out.slice(0, 200)}`);
    const bad = viaCmd(commandFor("UserPromptSubmit"), promptInput("帮我把登录接口加上 token 刷新", "s_bad"), dir, { ZCODE_TIME_BUDGET_NODE: "C:/nope/node.exe" });
    check("指定的路径不存在时回退到 PATH 里的 node", stateOf(dir, "s_bad").budgetSec === 480);
    drop(dir);
  }

  console.log("P. 启动脚本：sh 执行（macOS / Linux 走这条路，Windows 上用 Git Bash 模拟）");
  if (!hasSh()) {
    skip("sh 路径", "PATH 里没有 sh");
  } else {
    const dir = tmp();
    const res = viaSh("UserPromptSubmit", promptInput('把 "标题" 改成「你好」'), dir);
    check("sh 执行命令串，stdin 透传，中文正常", res && /本轮预算约 8 分钟/.test(ctx(res) ?? ""), res && `code=${res.code} out=${res.out.slice(0, 200)} err=${res.err.slice(0, 300)}`);
    const rules = viaSh("SessionStart", {}, dir);
    check("sh 下 SessionStart 注入规则", parse(rules)?.hookEventName === "SessionStart");
    const none = viaSh("UserPromptSubmit", promptInput("快速看一眼", "s_none"), dir, { PATH: SH_ONLY_PATH });
    check("sh 下没有 node：静默退出、不阻塞", none && none.code === 0 && none.out === "" && !existsSync(join(dir, "s_none.json")), none && `code=${none.code} out=${none.out.slice(0, 200)}`);
    drop(dir);
  }

  console.log("Q. 启动脚本的单次耗时");
  {
    const dir = tmp();
    if (WIN) {
      let t = performance.now();
      for (let i = 0; i < 5; i++) viaCmd(commandFor("PostToolUse"), toolInput(), dir);
      const cmdMs = (performance.now() - t) / 5;
      if (hasZCode) {
        t = performance.now();
        for (let i = 0; i < 5; i++) viaCmd(commandFor("PostToolUse"), toolInput(), dir, { PATH: BARE_PATH });
        console.log(`       cmd + PATH node ${cmdMs.toFixed(0)} ms/次；cmd + ZCode 自带运行时 ${((performance.now() - t) / 5).toFixed(0)} ms/次`);
      } else {
        console.log(`       cmd + PATH node ${cmdMs.toFixed(0)} ms/次`);
      }
    }
    if (hasSh()) {
      const t = performance.now();
      for (let i = 0; i < 5; i++) viaSh("PostToolUse", toolInput(), dir);
      console.log(`       sh + PATH node ${((performance.now() - t) / 5).toFixed(0)} ms/次`);
    }
    drop(dir);
  }
} else {
  console.log("L-Q. 启动脚本相关用例未运行（加 --launcher 运行）");
}
if (CMD_DIR) rmSync(CMD_DIR, { recursive: true, force: true });

console.log(`\n通过 ${pass}，失败 ${fail}，跳过 ${skipped}`);
process.exit(fail ? 1 : 0);
