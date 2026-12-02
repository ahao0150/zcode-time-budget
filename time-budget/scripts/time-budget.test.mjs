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
const toolInput = (sid = SID, toolName = "Bash", extra = {}) => ({
  hook_event_name: "PostToolUse",
  session_id: sid,
  sessionId: sid,
  tool_name: toolName,
  tool_use_id: extra.tool_use_id ?? "tu_1",
  ...extra,
});
const preToolInput = (sid = SID, toolName = "Bash", toolUseId = "tu_slow") => ({
  hook_event_name: "PreToolUse",
  session_id: sid,
  sessionId: sid,
  tool_name: toolName,
  tool_use_id: toolUseId,
});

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
    // 纯文本/总结/反馈/查询：无需问号或“简单”也归入轻量档
    ["给我一份问题反馈", "fast", 120],
    ["帮我写一份问题反馈", "fast", 120],
    ["帮我总结一下刚才的改动", "fast", 120],
    ["看一下前两轮的预算记录", "fast", 120],
    // 明确指向工程实体的写作请求仍按开发处理
    ["帮我写一个登录接口", "normal", 480],
    ["帮我写一份单元测试", "normal", 480],
    // 多目标并列与性能复合开发：自动升至 large (20 分钟)
    ["支持 Spine 约束/裁剪/序列编辑 + 时间轴 + 属性面板 + 导出回导 + 去烘焙提速", "large", 1200],
    ["支持 Spine 约束编辑；在时间轴里加上关键帧轨道；属性面板补齐参数设置；再把导出回导加上去", "large", 1200],
    ["1. 新增用户权限接口\n2. 修改前端列表页展示\n3. 补充导出与回归测试", "large", 1200],
    ["300+ 骨骼切动画卡顿，优化一下播放性能并补回归测试", "large", 1200],
  ];
  for (const [prompt, level, sec] of cases) {
    const res = run("prompt", promptInput(prompt), dir);
    const st = stateOf(dir);
    check(`${JSON.stringify(prompt.slice(0, 18))} -> ${level}/${sec}s`, st.level === level && st.budgetSec === sec && !!ctx(res) && res.code === 0, `got ${st.level}/${st.budgetSec} code=${res.code} err=${res.err}`);
  }
  console.log("       " + ctx(run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir)));
  console.log("       " + ctx(run("prompt", promptInput("给我一份问题反馈"), dir)));
  console.log("       " + ctx(run("prompt", promptInput("300+ 骨骼切动画卡顿，优化一下播放性能并补回归测试"), dir)));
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

console.log("C. 工具调用后的节点提醒与分阶段文案（normal 档 8 分钟）");
{
  const dir = tmp();
  check("没有本轮状态时静默放行", (() => { const r = run("tool", toolInput(), dir); return r.out === "" && r.code === 0; })());
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  const file = join(dir, `${SID}.json`);
  const setStart = (secAgo) => writeFileSync(file, JSON.stringify({ start: Date.now() - secAgo * 1000, budgetSec: 480, level: "normal", calibrated: false }));

  check("前 19 次非只读调用不提醒", Array.from({ length: 19 }, () => ctx(run("tool", toolInput(SID, "Bash"), dir))).every((n) => n === null));
  const hit20 = ctx(run("tool", toolInput(SID, "Bash"), dir));
  check("第 20 次调用触发调用次数提醒", /工具调用已达 20 次/.test(hit20 ?? ""), hit20);
  check("第 21 次不重复", ctx(run("tool", toolInput(SID, "Bash"), dir)) === null);

  const at = (secAgo, toolName, re, name, extra = {}) => {
    setStart(secAgo);
    const first = ctx(run("tool", toolInput(SID, toolName, extra), dir));
    check(name, re.test(first ?? "") && ctx(run("tool", toolInput(SID, toolName, extra), dir)) === null, first);
    if (first) console.log("       " + first);
  };
  // 探索阶段（尚未发生文件写入）
  at(300, "Bash", /过半.*尚未修改代码/, "5 分钟（未写入）：过半提醒转入实现");
  at(510, "Bash", /到点.*尚未修改代码/, "8.5 分钟（未写入）：到点提醒收敛");
  // 进入实现/验证阶段（发生一次文件写入）
  at(750, "Edit", /超出 50%.*优先跑通最小验证/, "12.5 分钟（已写入）：超出 50% 提醒最小验证收尾", { tool_input: { file_path: "src/a.ts" } });
  at(1020, "Bash", /超出 100%.*立即收敛.*最小验证/, "17 分钟（已写入）：超出 100% 提醒收敛验证而非强行中断");
  at(1500, "Bash", /超出 200%.*最小验证/, "25 分钟（已写入）：超出 200% 仍保护最小验证");
  check("calls 日志行数 = 实际调用次数（31）", readFileSync(join(dir, `${SID}.calls`), "utf8").split("\n").length - 1 === 31);

  let notes = readFileSync(join(dir, `${SID}.notes`), "utf8").split("\n").length - 1;
  for (let k = 4; k < 12 && notes < 12; k++) {
    setStart(480 * k + 60);
    if (ctx(run("tool", toolInput(SID, "Bash"), dir))) notes++;
  }
  check(`提醒总数封顶 12 次（当前 ${notes}）`, notes === 12);
  writeFileSync(join(dir, `${SID}.calls`), "0\tother\t\n".repeat(79));
  check("达到上限后调用次数节点也不再提醒", ctx(run("tool", toolInput(SID, "Bash"), dir)) === null);
  drop(dir);
}

console.log("C2. 连续只读探索告警");
{
  const dir = tmp();
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  const first7 = Array.from({ length: 7 }, () => ctx(run("tool", toolInput(SID, "Read"), dir)));
  check("normal 档前 7 次连续只读不提醒", first7.every((n) => n === null));
  const hit8 = ctx(run("tool", toolInput(SID, "Read"), dir));
  check("第 8 次连续只读触发过度调研告警", /连续 8 次只读探索仍未修改代码/.test(hit8 ?? ""), hit8);
  check("第 9 次只读不重复提醒", ctx(run("tool", toolInput(SID, "Read"), dir)) === null);

  // 一旦写入代码，后续只读不再触发只读探索告警
  run("tool", toolInput(SID, "Edit", { tool_input: { file_path: "src/auth.ts" } }), dir);
  const afterWrite = Array.from({ length: 10 }, () => ctx(run("tool", toolInput(SID, "Read"), dir)));
  check("已进入写入阶段后，不再触发未修改代码的只读告警", afterWrite.every((n) => !n || !/只读探索/.test(n)));

  // fast 档不触发连续只读探索告警（只走正常调用次数节点）
  const dirFast = tmp();
  run("prompt", promptInput("看一下前两轮的预算记录"), dirFast);
  const fastReads = Array.from({ length: 7 }, () => ctx(run("tool", toolInput(SID, "Read"), dirFast)));
  check("fast 档前 7 次只读不触发只读告警", fastReads.every((n) => n === null));
  drop(dirFast);
  drop(dir);
}

console.log("C3. 慢工具等待时间扣除与并发区间合并");
{
  const dir = tmp();
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  const now = Date.now();
  // 假定本轮已经过了 300 秒（墙钟已过 8 分钟的一半），但其中 200 秒都在等 Bash 跑测试
  writeFileSync(join(dir, `${SID}.json`), JSON.stringify({ start: now - 300_000, budgetSec: 480, level: "normal", calibrated: false }));
  // 两个并发慢工具分别等了 [now-220s, now-60s] 和 [now-180s, now-20s]，合并区间为 [now-220s, now-20s] = 200s（不是 320s）
  writeFileSync(join(dir, `${SID}.waits`), `${now - 220_000}\t${now - 60_000}\n${now - 180_000}\t${now - 20_000}\n`);
  check("扣除 200s 工具等待后有效用时约 100s（未过半），不误报过半", ctx(run("tool", toolInput(SID, "Bash"), dir)) === null);

  // 墙钟推进到 460 秒，减去 200 秒工具等待后有效用时约 260 秒（刚好过半）
  writeFileSync(join(dir, `${SID}.json`), JSON.stringify({ start: now - 460_000, budgetSec: 480, level: "normal", calibrated: false }));
  const halfNote = ctx(run("tool", toolInput(SID, "Bash"), dir));
  check("有效用时过半时触发提醒，并标明含工具等待", /有效用时.*含工具等待 3 分 20 秒.*过半/.test(halfNote ?? ""), halfNote);
  if (halfNote) console.log("       " + halfNote);

  // 测试 pretool -> toolfail 也能正常结算等待时间且无 stdout
  const preRes = run("pretool", preToolInput(SID, "Bash", "tu_fail1"), dir);
  check("pretool 静默退出、创建 pending 标记", preRes.code === 0 && preRes.out === "" && existsSync(join(dir, `${SID}.p_tu_fail1`)));
  writeFileSync(join(dir, `${SID}.p_tu_fail1`), String(Date.now() - 15_000));
  const failRes = run("toolfail", { hook_event_name: "PostToolUseFailure", session_id: SID, tool_name: "Bash", tool_use_id: "tu_fail1" }, dir);
  const waitsLines = readFileSync(join(dir, `${SID}.waits`), "utf8").trim().split("\n");
  check("toolfail 静默退出、清理 pending 并结算等待时长", failRes.code === 0 && failRes.out === "" && !existsSync(join(dir, `${SID}.p_tu_fail1`)) && waitsLines.length === 3);
  drop(dir);
}

console.log("C4. 自动预算校准（仅限自动推断档位、每轮最多一次）");
{
  // 1) fast 档发生代码写入 -> 自动升至 normal (480s)
  const dir1 = tmp();
  run("prompt", promptInput("给我一份问题反馈"), dir1);
  check("初始为 fast/120s", stateOf(dir1).level === "fast" && stateOf(dir1).budgetSec === 120);
  const cal1 = ctx(run("tool", toolInput(SID, "Edit", { tool_input: { file_path: "src/app.ts" } }), dir1));
  check("fast 档开始改代码 -> 自动校准至 normal/480s", /预算已自动校准为 8 分钟/.test(cal1 ?? "") && stateOf(dir1).level === "normal" && stateOf(dir1).budgetSec === 480 && stateOf(dir1).calibrated === true, cal1);
  // 已经校准过一次，再改 4 个文件不再二次升档
  for (const f of ["src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"]) {
    run("tool", toolInput(SID, "Edit", { tool_input: { file_path: f } }), dir1);
  }
  check("每轮最多校准一次：不会二次升至 large", stateOf(dir1).level === "normal" && stateOf(dir1).budgetSec === 480);
  drop(dir1);

  // 2) normal 档写入 4 个不同文件 -> 自动升至 large (1200s)
  const dir2 = tmp();
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir2);
  for (const f of ["src/a.ts", "src/b.ts", "src/c.ts", "src/a.ts"]) {
    check(`写入 ${f}（未满 4 个独立文件）不触发校准`, ctx(run("tool", toolInput(SID, "Edit", { tool_input: { file_path: f } }), dir2)) === null);
  }
  const cal2 = ctx(run("tool", toolInput(SID, "Write", { tool_input: { file_path: "src/d.ts" } }), dir2));
  check("第 4 个独立文件写入 -> 自动校准至 large/1200s", /已修改 4 个文件.*校准为 20 分钟/.test(cal2 ?? "") && stateOf(dir2).level === "large" && stateOf(dir2).budgetSec === 1200, cal2);
  if (cal2) console.log("       " + cal2);
  // 升档后新预算的过半节点（10 分钟）依然能正常触发
  writeFileSync(join(dir2, `${SID}.json`), JSON.stringify({ ...stateOf(dir2), start: Date.now() - 650_000 }));
  const newHalf = ctx(run("tool", toolInput(SID, "Bash"), dir2));
  check("升档后按新 20 分钟预算正常触发过半提醒", /预算 20 分钟.*过半/.test(newHalf ?? ""), newHalf);
  drop(dir2);

  // 3) 显式限时绝不自动升档
  const dir3 = tmp();
  run("prompt", promptInput("限时 5 分钟，把报错修掉"), dir3);
  for (const f of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]) {
    run("tool", toolInput(SID, "Edit", { tool_input: { file_path: f } }), dir3);
  }
  check("用户显式限时即使改 5 个文件也不自动升档", stateOf(dir3).level === "explicit" && stateOf(dir3).budgetSec === 300);
  drop(dir3);
}

console.log("D. 调用次数节点随预算伸缩");
{
  const cases = [
    ["快速看一眼", [8, 16]],
    ["帮我把登录接口加上 token 刷新", [20, 40]],
    ["300+ 骨骼切动画卡顿，优化一下播放性能并补回归测试", [50, 100]],
    ["彻底重构这个模块的架构", [60, 120]],
  ];
  for (const [prompt, marks] of cases) {
    const dir = tmp();
    run("prompt", promptInput(prompt), dir);
    const seen = [];
    for (let i = 1; i <= marks[1]; i++) {
      const n = ctx(run("tool", toolInput(SID, "Bash"), dir));
      if (n) seen.push(Number((n.match(/已达 (\d+) 次/) ?? [])[1]));
    }
    check(`${JSON.stringify(prompt.slice(0, 18))} -> 节点 ${marks}`, JSON.stringify(seen) === JSON.stringify(marks), JSON.stringify(seen));
    drop(dir);
  }
}

console.log("E. 并发调用不会重复提醒");
{
  const dir = tmp();
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  writeFileSync(join(dir, `${SID}.calls`), "0\tother\t\n".repeat(12));
  const results = await Promise.all(Array.from({ length: 16 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK, "tool"], { env: { ...process.env, TIME_BUDGET_STATE_DIR: dir } });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ out, code }));
    child.stdin.end(JSON.stringify(toolInput(SID, "Bash")));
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
  writeFileSync(join(dir, `${SID}.calls`), "0\tother\t\n".repeat(19));
  const tool = run("tool", toolInput(SID, "Bash"), dir);
  check("PostToolUse 的事件名正确、纯 ASCII", parse(tool).hookEventName === "PostToolUse" && /^[\x00-\x7f]*$/.test(tool.out));
  const quiet = run("tool", toolInput(SID, "Bash"), dir);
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
  check("预算占位符已换成四档默认值", text.includes("约 2 分钟") && text.includes("约 8 分钟") && text.includes("约 20 分钟") && text.includes("约 40 分钟") && !text.includes("{{"));
  console.log("       规则文本 " + text.length + " 字符");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ budgetMin: { fast: 3, large: 25, deep: 90 } }));
  const custom = parse(run("rules", undefined, dir)).additionalContext;
  check("改了配置后规则文本里的数字跟着变", custom.includes("约 3 分钟") && custom.includes("约 25 分钟") && custom.includes("约 1 小时 30 分") && custom.includes("约 8 分钟"));
  drop(dir);
}

console.log("H. config.json 覆盖默认配置");
{
  const dir = tmp();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ budgetMin: { normal: 3, large: 25 }, maxNotes: 1 }));
  const res = run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  check("normal 档改为 3 分钟", stateOf(dir).budgetSec === 180 && /约 3 分钟/.test(ctx(res)));
  const resLarge = run("prompt", promptInput("300+ 骨骼切动画卡顿，优化一下播放性能并补回归测试"), dir);
  check("large 档改为 25 分钟", stateOf(dir).budgetSec === 1500 && /约 25 分钟/.test(ctx(resLarge)));
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  writeFileSync(join(dir, `${SID}.calls`), "0\tother\t\n".repeat(19));
  check("maxNotes = 1：第一次节点照常提醒", /工具调用已达 20 次/.test(ctx(run("tool", toolInput(SID, "Bash"), dir)) ?? ""));
  writeFileSync(join(dir, `${SID}.calls`), "0\tother\t\n".repeat(39));
  check("maxNotes = 1：之后不再提醒", ctx(run("tool", toolInput(SID, "Bash"), dir)) === null);
  writeFileSync(join(dir, "config.json"), "garbage{");
  run("prompt", promptInput("帮我把登录接口加上 token 刷新"), dir);
  check("config.json 损坏时回退默认值", stateOf(dir).budgetSec === 480);
  writeFileSync(join(dir, "config.json"), JSON.stringify({ budgetMin: { normal: -5, fast: "x", large: 0 }, maxNotes: "many" }));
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
  for (const [name, mode, raw] of [["stdin 为空", "prompt", ""], ["stdin 非法 JSON", "prompt", "not json{"], ["stdin 是数组", "tool", "[1,2]"], ["pretool 非法 JSON", "pretool", "{"]]) {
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
    const pre = viaCmd(commandFor("PreToolUse"), preToolInput(SID, "Bash", "tu_cmd1"), dir);
    check("PreToolUse 经启动脚本静默记录 pending", pre.code === 0 && pre.out === "" && existsSync(join(dir, `${SID}.p_tu_cmd1`)), `code=${pre.code} err=${pre.err.slice(0, 300)}`);
    const tool = viaCmd(commandFor("PostToolUse"), toolInput(SID, "Bash", { tool_use_id: "tu_cmd1" }), dir);
    check("PostToolUse 经启动脚本被执行、计数并清理 pending", tool.code === 0 && !existsSync(join(dir, `${SID}.p_tu_cmd1`)) && readFileSync(join(dir, `${SID}.calls`), "utf8").split("\n").length - 1 === 1, `code=${tool.code} err=${tool.err.slice(0, 300)}`);
    const failHook = viaCmd(commandFor("PostToolUseFailure"), { hook_event_name: "PostToolUseFailure", session_id: SID, tool_name: "Bash", tool_use_id: "tu_cmd2" }, dir);
    check("PostToolUseFailure 经启动脚本静默执行", failHook.code === 0 && failHook.out === "", `code=${failHook.code} err=${failHook.err.slice(0, 300)}`);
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
