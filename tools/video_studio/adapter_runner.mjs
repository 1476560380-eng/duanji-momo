/**
 * 导演审片台 2.0 · 全通道统一运行器（TS v2 插件 + 即梦画布 CLI 原生驱动 + Updream CLI 免填直连 + 墨鱼丸本机桥零泄密代理）
 *
 * 核心特性：
 * 1. 即梦 CLI (`protocol: "cli"`, `jimeng-canvas` / `dreamina`) 原生两阶段异步驱动：
 *    - Profile 级串行建节点锁（防并发撞画布） + 立即返回持久化 `cli:<base64url>` 断点续查令牌
 *    - 自动将 `参考图N / 参考音频N / 参考视频N` 映射为 `{{res:<uuid>}}`，自动适配 `m2v / first_last_frame / t2v` 及分辨率/时长档位
 * 2. Updream (`Up视频 / Up图片`) 自动直连本机 `~/.updream/cli.json`（免手动粘贴 Key，关掉墨鱼丸也能 24h 独立挂机）
 * 3. 墨鱼丸本机安全桥 (`data/.runtime-bridge.json`) 全通道零泄密代理：
 *    - 其余全部加密通道（火灵/漫小白/牛扎天/智谱/Agnes/65535 及未来新增通道）在墨鱼丸运行时直接通过本机桥代理执行，密钥永不出墨鱼丸内存
 * 4. 雪花 ID 无损 HTTP 层 + 本地参考图 SHA256 12h 远端 URL 缓存 + 0 积分沙盒 `httpTransport` / `cliExecutor` 注入
 */

import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import vm from "node:vm";
import moduleApi from "node:module";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const BRIDGE_DELEGATED_KEY_TOKEN = "__MYW_BRIDGE_DELEGATED_KEY__";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp3": "audio/mpeg",
  ".wav": "image/wav".replace("image/", "audio/"),
  ".m4a": "audio/mp4",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
};

const CLI_BINARY_BY_SERVICE = {
  "jimeng-canvas": "dreamina-canvas",
  dreamina: "dreamina",
  libtv: "libtv",
};

export function guessMimeType(filename = "") {
  const ext = path.extname(String(filename).toLowerCase());
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

export function encodeTsv2Token(task, input) {
  const payload = JSON.stringify({ task, input });
  return `tsv2:${Buffer.from(payload, "utf8").toString("base64")}`;
}

export function decodeTsv2Token(token = "") {
  if (!String(token).startsWith("tsv2:")) {
    return { task: { id: String(token), kind: "video" }, input: { kind: "video" } };
  }
  const b64 = String(token).slice(5);
  return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
}

export function encodeCliToken(handle) {
  return `cli:${Buffer.from(JSON.stringify(handle), "utf8").toString("base64url")}`;
}

export function decodeCliToken(token = "") {
  if (!String(token).startsWith("cli:")) {
    throw new Error("无效的 CLI 远端任务令牌");
  }
  return JSON.parse(Buffer.from(String(token).slice(4), "base64url").toString("utf8"));
}

export function normalizeJimengProjectId(raw) {
  const s = String(raw ?? "").trim();
  if (UUID_RE.test(s)) return s;
  try {
    const u = new URL(s);
    const hit = u.pathname.match(/\/ai-canvas\/([^/]+)/i)?.[1] || "";
    return UUID_RE.test(hit) ? hit : "";
  } catch {
    return "";
  }
}

export function parseCliJsonOutput(rawText = "") {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return {};
  try {
    return JSON.parse(trimmed);
  } catch {}
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(lines[i]);
    } catch {}
  }
  return { message: trimmed };
}

/**
 * 将提示词中的 `参考图1 / 参考音频1 / 参考视频1` 精确替换为即梦画布 `{{res:<resourceUuid>}}`
 */
export function formatJimengCanvasPrompt(promptText, references = [], resourceIds = []) {
  const grouped = { image: [], audio: [], video: [] };
  references.forEach((ref, idx) => {
    const k = ref?.kind === "audio" ? "audio" : ref?.kind === "video" ? "video" : "image";
    grouped[k].push(resourceIds[idx]);
  });
  return String(promptText || "").replace(/参考(图|音频|视频)\s*(\d+)/g, (full, kindCn, numStr) => {
    const bucket = kindCn === "图" ? "image" : kindCn === "音频" ? "audio" : "video";
    const rid = grouped[bucket][Number(numStr) - 1];
    return rid ? `{{res:${rid}}}` : full;
  });
}

/**
 * 与墨鱼丸 cli-providers.mjs selectCanvasMode 100% 一致的即梦画布模式匹配器
 */
export function selectJimengCanvasMode(modelEntry, kind, references = []) {
  const counts = { image: 0, audio: 0, video: 0 };
  for (const r of references) {
    const k = r?.kind === "audio" ? "audio" : r?.kind === "video" ? "video" : "image";
    counts[k]++;
  }
  const preferredModes =
    kind === "image"
      ? references.length
        ? ["i2i"]
        : ["t2i"]
      : references.length
        ? ["m2v", "first_last_frame"]
        : ["t2v"];

  const cliModes = modelEntry?.cliModes || [];
  for (const wantName of preferredModes) {
    for (const mode of cliModes) {
      if (mode.name !== wantName) continue;
      const spec = mode.references || { min: 0, max: 0, types: [] };
      if (references.length < (spec.min ?? 0) || references.length > (spec.max ?? 0)) continue;
      const overMax = Object.entries(counts).some(([mType, cnt]) => {
        const tSpec = (spec.types || []).find((x) => x.mediaType === mType);
        return cnt > (tSpec?.max ?? 0);
      });
      if (overMax) continue;
      if (
        Array.isArray(spec.requireAnyOfTypes) &&
        spec.requireAnyOfTypes.length > 0 &&
        !spec.requireAnyOfTypes.some((t) => counts[t] > 0)
      ) {
        continue;
      }
      const underMin = (spec.types || []).some((tSpec) => counts[tSpec.mediaType] < (tSpec.min ?? 0));
      if (underMin) continue;
      return mode;
    }
  }
  throw new Error(
    `参考素材组合（图${counts.image}/音${counts.audio}/视${counts.video}）不符合当前即梦模型「${modelEntry?.name || modelEntry?.id || ""}」支持的模式`
  );
}

/**
 * 跨机自适应定位 ffmpeg / ffprobe 可执行文件：
 * 环境变量 -> Homebrew (/opt/homebrew/bin, /usr/local/bin) -> 墨鱼丸内置 resources/tools -> 系统 PATH
 */
const _resolvedMediaBinCache = new Map();
export function resolveMediaBin(toolName = "ffmpeg", moyuwanDataDir = "") {
  const key = `${toolName}::${moyuwanDataDir || ""}`;
  if (_resolvedMediaBinCache.has(key)) return _resolvedMediaBinCache.get(key);
  const envVal = String(process.env[`${String(toolName).toUpperCase()}_PATH`] || "").trim();
  const candidates = [];
  if (envVal) candidates.push(envVal);
  candidates.push(`/opt/homebrew/bin/${toolName}`, `/usr/local/bin/${toolName}`);
  const appRoots = [];
  if (moyuwanDataDir) appRoots.push(path.resolve(moyuwanDataDir, ".."));
  const envApp = String(process.env.MOYUWAN_APP_PATH || "").trim();
  if (envApp) appRoots.push(envApp.endsWith(".app") ? path.join(envApp, "Contents", "Resources", "app") : envApp);
  const home = os.homedir();
  appRoots.push(
    path.join(home, "Desktop", "墨鱼丸工作台.app", "Contents", "Resources", "app"),
    "/Applications/墨鱼丸工作台.app/Contents/Resources/app",
    path.join(home, "Applications", "墨鱼丸工作台.app", "Contents", "Resources", "app")
  );
  for (const r of appRoots) {
    candidates.push(path.join(r, "resources", "tools", toolName), path.join(r, "resources", "bin", toolName));
  }
  const hit = candidates.find((p) => {
    try { return p && fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
  }) || toolName;
  _resolvedMediaBinCache.set(key, hit);
  return hit;
}

/**
 * 与墨鱼丸 video-trim.mjs extractVideoTail 100% 一致的真末帧无损 PNG 提取
 */
export async function extractExactVideoTailPng(videoPath, outPngPath, ffmpegBin = "") {
  const bin = ffmpegBin || resolveMediaBin("ffmpeg");
  const { stdout, stderr } = await execFileAsync(
    bin,
    [
      "-hide_banner",
      "-loglevel",
      "warning",
      "-nostdin",
      "-sseof",
      "-0.5",
      "-t",
      "1",
      "-i",
      videoPath,
      "-map",
      "0:v:0",
      "-vf",
      "reverse",
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "pipe:1",
    ],
    { encoding: "buffer", timeout: 20000, maxBuffer: 64 * 1024 * 1024 }
  );
  if (!stdout?.length || /cannot use -sseof/i.test(stderr?.toString() || "")) {
    throw new Error(`无法提取上段视频末尾帧: ${videoPath}`);
  }
  if (outPngPath) {
    fs.mkdirSync(path.dirname(outPngPath), { recursive: true });
    fs.writeFileSync(outPngPath, stdout);
  }
  return stdout;
}

function isUpdreamProvider(provider) {
  if (!provider) return false;
  const url = String(provider.baseUrl || provider.endpoint || "").toLowerCase();
  const nm = String(provider.name || "").toLowerCase();
  const src = String(provider.adapterFilePath || provider.source || "").toLowerCase();
  return url.includes("updream.cn") || nm.includes("updream") || /^up\s*(?:视频|图片)/.test(nm) || src.includes("updream");
}

function newJimengNodeId() {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  const bytes = crypto.randomBytes(10);
  return "node_" + [...bytes].map((b) => alphabet[b & 31]).join("");
}

export class AdapterRuntimeHost {
  constructor({
    settingsPath,
    providerKeysPath = "",
    moyuwanMediaDir,
    extraLocalMediaDirs = [],
    store = null,
    httpTransport = null, // 0积分沙盒 HTTP 拦截器
    cliExecutor = null, // 0积分沙盒 CLI 拦截器: (provider, args, opts) => Promise<parsedJson>
    updreamCliConfigPath = path.join(os.homedir(), ".updream", "cli.json"),
    updreamBinPath = path.join(os.homedir(), ".local", "bin", "updream"),
    runtimeBridgePath = "",
    cliBinariesDir = "",
    cliRuntimeRootDir = "",
    allowLiveNetwork = false,
  }) {
    this.settingsPath = settingsPath;
    this.providerKeysPath = providerKeysPath;
    this.moyuwanMediaDir = moyuwanMediaDir;
    this.extraLocalMediaDirs = extraLocalMediaDirs;
    this.store = store;
    this.httpTransport = httpTransport;
    this.cliExecutor = cliExecutor;
    this.updreamCliConfigPath = updreamCliConfigPath;
    this.updreamBinPath = updreamBinPath;
    this.allowLiveNetwork = allowLiveNetwork;

    const moyuwanDataDir = settingsPath ? path.dirname(settingsPath) : "";
    this.runtimeBridgePath =
      runtimeBridgePath || (moyuwanDataDir ? path.join(moyuwanDataDir, ".runtime-bridge.json") : "");
    this.cliBinariesDir =
      cliBinariesDir || (moyuwanDataDir ? path.resolve(moyuwanDataDir, "../resources/cli") : "");
    this.cliRuntimeRootDir =
      cliRuntimeRootDir || path.join(os.tmpdir(), "duanji-videogen-cli-runtime");

    this._settingsCache = null;
    this._settingsMtimeMs = 0;
    this._compiledCache = new Map();
    this._cliProfileQueues = new Map(); // profileKey -> Promise chain (串行化画布节点创建)
    this._autoCreatedCliProjects = new Map(); // profileKey -> projectId
    this._cliQuoteCache = new Map(); // quoteKey -> { ts, day, result }
    this._liveBalanceCache = null;   // { ts, day, data }
    this._liveBalanceInflight = null;
    this._bridgeProxyCapCache = { key: "", supported: null, checkedAt: 0 };
    this.uploadStats = { cacheHits: 0, networkUploads: 0 };
  }

  _getLocalDayStamp(ts = Date.now()) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  /**
   * 检查墨鱼丸本机 `.runtime-bridge.json` 是否在线（动态读取最新端口与随机 Token）
   */
  getLiveMoyuwanBridgeInfo() {
    if (!this.runtimeBridgePath || !fs.existsSync(this.runtimeBridgePath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.runtimeBridgePath, "utf8"));
      if (!raw?.port || !raw?.token || !raw?.pid) return null;
      process.kill(Number(raw.pid), 0);
      return {
        port: Number(raw.port),
        token: String(raw.token),
        pid: Number(raw.pid),
      };
    } catch {
      return null;
    }
  }

  /**
   * 读取本机 `updream auth login` 生成的 `~/.updream/cli.json` 凭证（兼容 updream-supplier.ts parseAuth）
   */
  _readUpdreamCliAuthString() {
    if (!this.updreamCliConfigPath || !fs.existsSync(this.updreamCliConfigPath)) return "";
    try {
      const cfg = JSON.parse(fs.readFileSync(this.updreamCliConfigPath, "utf8"));
      const apiKey = String(cfg?.api_key || cfg?.apiKey || "").trim();
      if (!apiKey) return "";
      const projectId = String(cfg?.project_id || cfg?.project || "").trim();
      const teamId = String(cfg?.team_id || cfg?.team || "").trim();
      if (projectId || teamId) {
        return JSON.stringify({
          api_key: apiKey,
          ...(projectId ? { project_id: projectId } : {}),
          ...(teamId ? { team_id: teamId } : {}),
        });
      }
      return apiKey;
    } catch {
      return "";
    }
  }

  /**
   * 探测运行中的墨鱼丸本机桥是否已激活 /providers/proxy-http（按 pid:port 缓存；重启墨鱼丸后自动失效并立刻激活！）
   */
  async _probeMoyuwanBridgeProxySupported(bridge = null) {
    const b = bridge || this.getLiveMoyuwanBridgeInfo();
    if (!b) return false;
    const key = `${b.pid}:${b.port}`;
    if (this._bridgeProxyCapCache.key === key && this._bridgeProxyCapCache.supported !== null) {
      return this._bridgeProxyCapCache.supported;
    }
    try {
      const resp = await fetch(`http://127.0.0.1:${b.port}/providers/proxy-http`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Bridge-Token": b.token,
        },
        body: JSON.stringify({ providerId: "__probe__" }),
        signal: AbortSignal.timeout(2500),
      });
      // 404 = 墨鱼丸尚未重启到带 /providers/proxy-http 的新版；400/501/200 = 新版桥接已激活！
      const supported = resp.status !== 404;
      this._bridgeProxyCapCache = { key, supported, checkedAt: Date.now() };
      return supported;
    } catch {
      return false;
    }
  }

  _hasDistinctUpdreamEncryptedKey(provider) {
    if (!provider || !isUpdreamProvider(provider) || !provider.encryptedKey) return false;
    const all = this.loadProviders();
    const myPrefix = String(provider.encryptedKey).slice(0, 32);
    return all.some(
      (other) =>
        other &&
        other.id !== provider.id &&
        isUpdreamProvider(other) &&
        other.encryptedKey &&
        String(other.encryptedKey).slice(0, 32) !== myPrefix
    );
  }

  /**
   * 统一解析任意通道的就绪状态与凭证来源（严格按通道隔离密钥，绝不把 Up视频2 串用成旧账号 Up视频！）
   */
  resolveProviderAuthInfo(provider) {
    if (!provider) {
      return { ready: false, source: "none", label: "未知通道", apiKey: "" };
    }
    if (provider.protocol === "cli") {
      return {
        ready: true,
        source: "cli",
        label: "本机 CLI 直连就绪",
        apiKey: "__CLI_NATIVE__",
      };
    }
    if (provider.apiKey || provider.key) {
      return {
        ready: true,
        source: "inline",
        label: "已配置密钥",
        apiKey: String(provider.apiKey || provider.key),
      };
    }
    if (this.providerKeysPath && fs.existsSync(this.providerKeysPath)) {
      try {
        const map = JSON.parse(fs.readFileSync(this.providerKeysPath, "utf8"));
        const hit = map[provider.id] || map[provider.name];
        if (hit && String(hit).trim()) {
          return {
            ready: true,
            source: "standalone_file",
            label: "本地独立密钥就绪",
            apiKey: String(hit).trim(),
          };
        }
      } catch {}
    }

    const bridge = this.getLiveMoyuwanBridgeInfo();
    const bridgeKey = bridge ? `${bridge.pid}:${bridge.port}` : "";
    const bridgeProxyKnownDead = Boolean(
      bridge && this._bridgeProxyCapCache.key === bridgeKey && this._bridgeProxyCapCache.supported === false
    );

    // 优先走墨鱼丸本机桥（精准按 provider.id 解密该通道专属密钥，Up视频 / Up视频2 / 漫小白 等 100% 账号隔离绝不串号！）
    if (provider.encryptedKey && bridge && !bridgeProxyKnownDead) {
      return {
        ready: true,
        source: "moyuwan_bridge",
        label: "墨鱼丸本机桥已打通（专属密钥）",
        apiKey: BRIDGE_DELEGATED_KEY_TOKEN,
      };
    }

    // 仅当不存在「多套不同 Updream 账号密钥冲突」或是历史已停用通道（供在途轮询收尾）时，才允许回退 ~/.updream/cli.json
    if (isUpdreamProvider(provider)) {
      const hasMultiAccountConflict = provider.enabled !== false && this._hasDistinctUpdreamEncryptedKey(provider);
      if (hasMultiAccountConflict) {
        return {
          ready: false,
          source: bridgeProxyKnownDead ? "moyuwan_bridge_restart_required" : "moyuwan_offline",
          label: bridgeProxyKnownDead
            ? "检测到新账号密钥：请重启一次墨鱼丸工作台激活桥接（或点 🔑 绑定独立 Key）"
            : "启动墨鱼丸后自动直通新账号密钥（或点 🔑 绑定独立 Key）",
          apiKey: "",
        };
      }
      const updreamAuth = this._readUpdreamCliAuthString();
      if (updreamAuth) {
        return {
          ready: true,
          source: "updream_cli",
          label: "Updream CLI 已自动打通",
          apiKey: updreamAuth,
        };
      }
    }

    if (!this.allowLiveNetwork && (this.httpTransport || this.cliExecutor)) {
      return {
        ready: true,
        source: "sandbox_mock",
        label: "沙盒 0 积分模拟就绪",
        apiKey: "sandbox_0credit_mock_api_key",
      };
    }
    return {
      ready: false,
      source: provider.encryptedKey
        ? (bridgeProxyKnownDead ? "moyuwan_bridge_restart_required" : "moyuwan_offline")
        : "missing",
      label: provider.encryptedKey
        ? (bridgeProxyKnownDead
            ? "请重启一次墨鱼丸工作台激活桥接（或点 🔑 绑定独立 Key）"
            : "启动墨鱼丸后自动打通（或可选绑离线Key）")
        : "待在墨鱼丸配置通道",
      apiKey: "",
    };
  }

  /**
   * 自动解析当前有效的视频服务商：若草稿/路由指向的旧通道在墨鱼丸中已被停用（如 Up视频 → Up视频2），
   * 自动同源无缝切换到新启用的同类视频通道，并尽可能保留原选模型（如 happywan）！
   */
  resolveActiveVideoProvider(rawProviderId, preferredModel = "") {
    const all = this.loadProviders();
    const raw = rawProviderId ? all.find((p) => p && p.id === rawProviderId) || null : null;
    const enabledVideoProvs = all.filter((p) => {
      if (!p || p.enabled === false) return false;
      if (p.protocol !== "adapter" && p.protocol !== "cli") return false;
      const hasCat = (p.modelCatalog || []).some(
        (m) => (m.kind === "video" || m.type === "video") && m.enabled !== false && m.available !== false
      );
      return hasCat || Boolean(p.videoModel);
    });

    if (raw && raw.enabled !== false) {
      return {
        provider: raw,
        modelId: preferredModel || raw.videoModel || "",
        migratedFrom: null,
      };
    }

    if (!enabledVideoProvs.length) {
      return {
        provider: raw || all[0] || null,
        modelId: preferredModel || raw?.videoModel || "",
        migratedFrom: null,
      };
    }

    const originOf = (p) => {
      try { return p?.baseUrl ? new URL(p.baseUrl).origin.toLowerCase() : ""; } catch { return ""; }
    };
    const rawOrigin = originOf(raw);
    const rawName = String(raw?.name || "").trim();
    const rawIsVideoNamed = /视频|video/i.test(rawName);
    const rawPrefix = rawName.replace(/[\d\s_-]+$/, "");

    let best = enabledVideoProvs[0];
    let bestScore = -1;
    for (const cand of enabledVideoProvs) {
      let score = 0;
      const cOrigin = originOf(cand);
      const cName = String(cand.name || "").trim();
      if (rawOrigin && cOrigin && cOrigin === rawOrigin) score += 100;
      if (raw && isUpdreamProvider(raw) && isUpdreamProvider(cand)) score += 60;
      if (rawIsVideoNamed && /视频|video/i.test(cName)) score += 45;
      if (!/图片|image/i.test(cName)) score += 15;
      if (rawPrefix && rawPrefix.length >= 2 && cName.startsWith(rawPrefix)) score += 25;
      if (raw?.protocol && cand.protocol === raw.protocol) score += 10;
      const supportsPrefModel = preferredModel && (cand.modelCatalog || []).some(
        (m) => (m.kind === "video" || m.type === "video") && m.enabled !== false && m.id === preferredModel
      );
      if (supportsPrefModel) score += 30;
      if (score > bestScore) {
        bestScore = score;
        best = cand;
      }
    }

    const bestSupportsPref = preferredModel && (best.modelCatalog || []).some(
      (m) => (m.kind === "video" || m.type === "video") && m.enabled !== false && m.id === preferredModel
    );
    const firstVideoModel = (best.modelCatalog || []).find(
      (m) => (m.kind === "video" || m.type === "video") && m.enabled !== false
    )?.id;

    return {
      provider: best,
      modelId: bestSupportsPref ? preferredModel : (best.videoModel || firstVideoModel || preferredModel || ""),
      migratedFrom: raw ? (raw.name || raw.id) : null,
    };
  }

  resolveProviderApiKey(provider) {
    return this.resolveProviderAuthInfo(provider).apiKey;
  }

  hasConfiguredApiKey(provider) {
    return this.resolveProviderAuthInfo(provider).ready;
  }

  /**
   * 实时监听读取 settings.json：用户在墨鱼丸切换参数、改配置或更新插件，0 秒自动热同步！
   */
  loadProviders() {
    if (!this.settingsPath || !fs.existsSync(this.settingsPath)) return [];
    const st = fs.statSync(this.settingsPath);
    if (!this._settingsCache || st.mtimeMs !== this._settingsMtimeMs) {
      this._settingsCache = JSON.parse(fs.readFileSync(this.settingsPath, "utf8"));
      this._settingsMtimeMs = st.mtimeMs;
    }
    return this._settingsCache.providers || [];
  }

  getProvider(providerId) {
    const list = this.loadProviders();
    return list.find((p) => p.id === providerId) || null;
  }

  listEnabledVideoProviders() {
    return this.loadProviders()
      .filter((p) => p.enabled !== false && (p.protocol === "adapter" || p.protocol === "cli"))
      .map((p) => {
        const auth = this.resolveProviderAuthInfo(p);
        const videoModels = (p.modelCatalog || []).filter(
          (m) => (m.kind === "video" || m.type === "video") && m.enabled !== false && m.available !== false
        );
        return {
          id: p.id,
          name: p.name,
          protocol: p.protocol,
          authSource: auth.source,
          authLabel: auth.label,
          hasKeyConfigured: auth.ready,
          defaultVideoModel: p.videoModel || videoModels[0]?.id || "",
          videoModels: videoModels.map((m) => ({
            id: m.id,
            name: m.name || m.id,
            ratios: m.ratios?.length ? m.ratios : m.outputSpecs?.ratios || [],
            resolutions: m.resolutions?.length ? m.resolutions : m.outputSpecs?.resolutions || [],
            durationTicks: m.duration_ticks || m.capabilities?.supported_durations || [],
            minDuration: m.minDuration ?? m.capabilities?.min_duration ?? undefined,
            maxDuration: m.maxDuration ?? m.capabilities?.max_duration ?? undefined,
            refTotalMax: m.capabilities?.ref_total_max ?? m.maxReferenceImages ?? 9,
            supportsAudioRef: Boolean(
              m.capabilities?.supports_reference_audio ?? Number(m.capabilities?.ref_audio_max || m.maxReferenceAudios || 0) > 0
            ),
          })),
        };
      })
      .filter((p) => p.videoModels.length > 0 || p.defaultVideoModel);
  }

  listEnabledImageModels() {
    const out = [];
    for (const p of this.loadProviders()) {
      if (!p || p.enabled === false) continue;
      const cat = Array.isArray(p.modelCatalog)
        ? p.modelCatalog.filter((m) => m && m.kind === "image" && m.enabled !== false && String(m.id || "").trim())
        : [];
      if (cat.length) {
        for (const m of cat) {
          out.push({
            key: `${p.id}::${m.id}`,
            providerId: p.id,
            providerName: p.name || p.id,
            modelId: m.id,
            modelName: m.name || m.id,
          });
        }
      } else if (p.imageModel && (p.capabilities?.includes?.("image") || p.imagePath || p.supportsImage)) {
        out.push({
          key: `${p.id}::${p.imageModel}`,
          providerId: p.id,
          providerName: p.name || p.id,
          modelId: p.imageModel,
          modelName: p.imageModel,
        });
      }
    }
    return out;
  }

  /* ============================================================================
   * 即梦 CLI (`jimeng-canvas` / `dreamina`) 原生两阶段非阻塞驱动
   * ============================================================================ */
  _resolveCliBinaryPath(provider) {
    if (provider?.cliPath) return path.resolve(provider.cliPath);
    const svc = provider?.cliService || "jimeng-canvas";
    const binName = CLI_BINARY_BY_SERVICE[svc];
    if (!binName) throw new Error(`未知的 CLI 服务类型: ${svc}`);
    const candidate = path.join(this.cliBinariesDir, binName);
    if (!fs.existsSync(candidate)) {
      throw new Error(`未找到即梦 CLI 可执行文件: ${candidate}`);
    }
    return candidate;
  }

  _enqueueCliProfile(provider, taskFn) {
    const key = `${provider?.cliService || "jimeng-canvas"}::${provider?.cliProfile || "default"}`;
    const prev = this._cliProfileQueues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(taskFn);
    const cleanup = next.finally(() => {
      if (this._cliProfileQueues.get(key) === cleanup) {
        this._cliProfileQueues.delete(key);
      }
    });
    this._cliProfileQueues.set(key, cleanup);
    return next;
  }

  async _execCliCommand(provider, args, { timeoutMs = 120000 } = {}) {
    if (this.cliExecutor) {
      return await this.cliExecutor(provider, args, { timeoutMs });
    }
    if (!this.allowLiveNetwork) {
      throw new Error("SAFETY_LOCK: 沙盒模式默认禁止触发真实 CLI 扣费请求 (allowLiveNetwork=false)");
    }

    const svc = provider?.cliService || "jimeng-canvas";
    const binPath = this._resolveCliBinaryPath(provider);
    await fsp.mkdir(this.cliRuntimeRootDir, { recursive: true });

    const prefixArgs =
      svc === "jimeng-canvas"
        ? ["--format", "json", "--non-interactive", "--profile", provider?.cliProfile || "default"]
        : [];
    const fullArgs = [...prefixArgs, ...args.map(String)];

    return await new Promise((resolve, reject) => {
      const child = spawn(binPath, fullArgs, {
        cwd: this.cliRuntimeRootDir,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let finished = false;
      let killErr = null;

      const done = (err, val) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };

      const timer = setTimeout(() => {
        killErr = new Error("即梦 CLI 操作超时；已有任务将继续查询，不会重复扣费");
        try {
          child.kill();
        } catch {}
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        if (stdout.length > 16 * 1024 * 1024) {
          killErr = new Error("CLI 输出超过 16 MB 限制");
          try {
            child.kill();
          } catch {}
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr = (stderr + chunk).slice(-12000);
      });
      child.on("error", (err) => done(new Error(`无法运行即梦 CLI: ${err.message}`)));
      child.on("close", (code) => {
        if (killErr) return done(killErr);
        const outJson = parseCliJsonOutput(stdout);
        const errJson = parseCliJsonOutput(stderr);
        const failedPayload = [outJson, errJson].find((x) => x?.ok === false || x?.success === false);
        const chosen = failedPayload || outJson;
        if (code !== 0 || failedPayload) {
          const baseMsg =
            chosen?.error?.message || chosen?.message || stderr.trim() || `CLI 退出码 ${code}`;
          const diags = Array.isArray(chosen?.error?.diagnostics)
            ? chosen.error.diagnostics.map((d) => d?.detail || d?.message).filter(Boolean)
            : [];
          const err = new Error(diags.length ? `${baseMsg}：${diags.join("；")}` : baseMsg);
          err.cliCode = chosen?.error?.code;
          err.cliExitCode = code;
          return done(err);
        }
        return done(null, svc === "libtv" ? chosen : (chosen?.data ?? chosen));
      });
    });
  }

  async _ensureJimengProjectId(provider) {
    const existing = normalizeJimengProjectId(provider?.cliProjectId || provider?.cliProjectUrl || "");
    if (existing) return existing;
    const pKey = `${provider?.cliService || "jimeng-canvas"}::${provider?.cliProfile || "default"}`;
    if (this._autoCreatedCliProjects.has(pKey)) {
      return this._autoCreatedCliProjects.get(pKey);
    }
    const created = await this._execCliCommand(provider, [
      "canvas",
      "create",
      "导演审片台 · 视频工作画布",
      "--project-id",
      crypto.randomUUID(),
    ]);
    const pid = normalizeJimengProjectId(created?.project?.projectId || created?.projectId);
    if (!pid) {
      throw new Error("即梦 CLI 未配置工作画布 ID，且自动创建画布未返回有效 UUID，请在墨鱼丸即梦设置中点击一次创建工作画布");
    }
    this._autoCreatedCliProjects.set(pKey, pid);
    return pid;
  }

  _buildJimengVideoTitle(promptText, submissionInput) {
    const explicit = String(submissionInput?.title || submissionInput?.name || "").trim();
    if (explicit) return `审片台 · ${explicit}`.slice(0, 40);
    const m = String(promptText || "").match(/第\s*\d+\s*[章集][^\n]{0,20}?第\s*\d+\s*段/);
    if (m) return `审片台 · ${m[0].trim()}`.slice(0, 40);
    return "审片台 · 视频生成";
  }

  async _submitCliVideo(provider, submissionInput) {
    const svc = provider?.cliService || "jimeng-canvas";
    const requestedModelId = String(submissionInput?.model || provider?.videoModel || "").trim();
    const references = Array.isArray(submissionInput?.references) ? submissionInput.references : [];
    const promptText = String(submissionInput?.prompt || "").trim();

    if (svc === "jimeng-canvas") {
      const modelEntry =
        (provider.modelCatalog || []).find(
          (m) => (m.kind === "video" || m.type === "video") && m.id === requestedModelId
        ) ||
        (provider.modelCatalog || []).find((m) => (m.kind === "video" || m.type === "video") && m.cliModes?.length);
      if (!modelEntry?.cliModes?.length) {
        throw new Error(`即梦 CLI 未找到模型「${requestedModelId || "默认"}」的画布模式目录，请在墨鱼丸即梦设置中点一次刷新模型`);
      }

      const mode = selectJimengCanvasMode(modelEntry, "video", references);
      const submitId = crypto.randomUUID();
      const nodeId = newJimengNodeId();
      const updateId = crypto.randomUUID();
      const resourceIds = references.map(() => crypto.randomUUID());
      const workDir = path.join(this.cliRuntimeRootDir, submitId);
      await fsp.mkdir(workDir, { recursive: true });

      // 1) 将本地参考图/音色音频/尾帧写入独立临时目录（并发隔离、不串文件）
      const stagedFiles = [];
      for (let i = 0; i < references.length; i++) {
        const ref = references[i];
        const refKind = ref?.kind === "audio" ? "audio" : ref?.kind === "video" ? "video" : "image";
        const { buffer, filename } = this.resolveLocalMediaBuffer(ref.url);
        const ext = path.extname(filename).replace(".", "") || (refKind === "image" ? "png" : refKind === "audio" ? "mp3" : "mp4");
        const localTmp = path.join(workDir, `ref_${i}.${/^[a-z0-9]+$/i.test(ext) ? ext : "bin"}`);
        await fsp.writeFile(localTmp, buffer);
        stagedFiles.push({ localTmp, refKind, resourceId: resourceIds[i] });
      }

      // 2) 画布节点上传、建节点、询价、确认与启动放入同一 Profile 串行队列，杜绝并发画布写入冲突！
      const handle = await this._enqueueCliProfile(provider, async () => {
        const projectId = await this._ensureJimengProjectId(provider);

        for (let i = 0; i < stagedFiles.length; i++) {
          const sf = stagedFiles[i];
          await this._execCliCommand(provider, [
            "resource",
            "upload",
            "--file",
            sf.localTmp,
            "--type",
            sf.refKind,
            "--project-id",
            projectId,
            "--resource-id",
            sf.resourceId,
          ]);
        }

        const mappedPrompt = formatJimengCanvasPrompt(promptText, references, resourceIds);
        const createArgs = [
          "node",
          "create",
          "video",
          "--project-id",
          projectId,
          "--node-id",
          nodeId,
          "--update-id",
          updateId,
          "--title",
          this._buildJimengVideoTitle(promptText, submissionInput),
          "--mode",
          mode.name,
          "--model",
          modelEntry.id,
          "--prompt",
          mappedPrompt,
          "--count",
          "1",
        ];

        const pushFlagAligned = (flagName, rawVal) => {
          const fSpec = (mode.flags || []).find((f) => f.flag === `--${flagName}`);
          if (!fSpec || rawVal === undefined || rawVal === null || rawVal === "") return;
          if (Array.isArray(fSpec.values) && fSpec.values.length > 0) {
            const exact = fSpec.values.find((v) => String(v).toLowerCase() === String(rawVal).toLowerCase());
            const chosen = exact ?? fSpec.values[0];
            createArgs.push(`--${flagName}`, String(chosen));
            return;
          }
          if (flagName === "duration") {
            let d = Math.round(Number(rawVal) || 5);
            if (Number.isFinite(fSpec.min)) d = Math.max(fSpec.min, d);
            if (Number.isFinite(fSpec.max)) d = Math.min(fSpec.max, d);
            createArgs.push("--duration", String(d));
            return;
          }
          createArgs.push(`--${flagName}`, String(rawVal));
        };

        pushFlagAligned("ratio", submissionInput.ratio || provider.ratio || "16:9");
        pushFlagAligned("resolution", submissionInput.resolution || provider.resolution || "720P");
        pushFlagAligned("size", submissionInput.size || provider.videoSize);
        pushFlagAligned("duration", submissionInput.duration || provider.duration || 15);

        for (const rid of resourceIds) {
          createArgs.push("--ref", `res:${rid}`);
        }

        await this._execCliCommand(provider, createArgs);

        const quoteRes = await this._execCliCommand(provider, [
          "node",
          "quote",
          "--project-id",
          projectId,
          "--node-id",
          nodeId,
        ]);
        const quotedCredits = Number(quoteRes?.totalMaxCredits ?? 0);
        const unlimited = provider.cliCreditUnlimited !== false;
        const ceiling = unlimited ? Math.max(quotedCredits, 0) : Number(provider.cliCreditCeiling ?? 0);
        if (!unlimited && quotedCredits > ceiling) {
          throw new Error(`即梦本次视频报价 ${quotedCredits} 积分，超过当前设定的单次上限 ${ceiling} 积分`);
        }

        let creditToken = "";
        if (quoteRes?.confirmationRequired) {
          const conf = await this._execCliCommand(provider, [
            "node",
            "confirm",
            "--project-id",
            projectId,
            "--node-id",
            nodeId,
            "--credit-ceiling",
            String(ceiling),
          ]);
          creditToken = String(conf?.creditConfirmationToken || "");
        }

        const runArgs = [
          "node",
          "run",
          "--project-id",
          projectId,
          "--node-id",
          nodeId,
          "--submit-id",
          submitId,
          ...(creditToken ? ["--credit-token", creditToken] : []),
        ];
        await this._execCliCommand(provider, runArgs);

        return {
          service: "jimeng-canvas",
          profile: provider.cliProfile || "default",
          projectId,
          nodeId,
          submitId,
          modelId: modelEntry.id,
          creditCost: quotedCredits,
          workDir,
        };
      });

      return {
        immediateCompleted: false,
        taskId: handle.submitId,
        remoteToken: encodeCliToken(handle),
      };
    }

    if (svc === "dreamina") {
      const submitId = crypto.randomUUID();
      const workDir = path.join(this.cliRuntimeRootDir, submitId);
      await fsp.mkdir(workDir, { recursive: true });
      const cmdName = references.length > 0 ? "multimodal2video" : "text2video";
      const args = [
        cmdName,
        `--model_version=${requestedModelId || provider.videoModel}`,
        `--prompt=${promptText}`,
        "--poll=0",
        `--session=${String(provider.cliSessionId || "0").trim()}`,
        `--ratio=${submissionInput.ratio || provider.ratio || "16:9"}`,
        `--duration=${Math.round(Number(submissionInput.duration || provider.duration || 5))}`,
        `--video_resolution=${String(submissionInput.resolution || provider.resolution || "720p").toLowerCase()}`,
      ];
      for (let i = 0; i < references.length; i++) {
        const ref = references[i];
        const refKind = ref?.kind === "audio" ? "audio" : ref?.kind === "video" ? "video" : "image";
        const { buffer, filename } = this.resolveLocalMediaBuffer(ref.url);
        const ext = path.extname(filename).replace(".", "") || "png";
        const localTmp = path.join(workDir, `ref_${i}.${ext}`);
        await fsp.writeFile(localTmp, buffer);
        args.push(`--${refKind}=${localTmp}`);
      }
      const res = await this._execCliCommand(provider, args, { timeoutMs: 180000 });
      const legacyId = String(res?.submit_id || "").trim();
      if (!legacyId) throw new Error("即梦对话 CLI 未返回有效 submit_id");
      const handle = {
        service: "dreamina",
        profile: provider.cliProfile || "default",
        legacyId,
        submitId,
        workDir,
      };
      return {
        immediateCompleted: false,
        taskId: legacyId,
        remoteToken: encodeCliToken(handle),
      };
    }

    throw new Error(`暂不支持的 CLI 服务类型: ${svc}`);
  }

  async _pollCliVideo(provider, remoteToken) {
    const handle = decodeCliToken(remoteToken);
    const svc = handle.service || provider?.cliService || "jimeng-canvas";

    if (svc === "jimeng-canvas") {
      const st = await this._execCliCommand(provider, [
        "operation",
        "status",
        handle.submitId,
        "--project-id",
        handle.projectId,
      ]);
      const stateStr = String(st?.state || "");
      if (/fail|cancel|reject/i.test(stateStr)) {
        return {
          status: "failed",
          error: st?.submissionError?.message || st?.message || "即梦画布生成失败",
        };
      }
      if (/^(success|succeeded|completed|done)$/i.test(stateStr)) {
        const okResources = (st?.resources || []).filter((r) =>
          /^(success|succeeded|completed|done)$/i.test(String(r?.state || ""))
        );
        if (!okResources.length) {
          return { status: "failed", error: "即梦任务已结束但未返回可用视频资源" };
        }
        const workDir = handle.workDir || path.join(this.cliRuntimeRootDir, handle.submitId);
        await fsp.mkdir(workDir, { recursive: true });
        const finalFile = path.join(workDir, "result-0.mp4");
        const stat = await fsp.stat(finalFile).catch(() => null);
        if (!stat?.isFile() || stat.size === 0) {
          const tmpDl = path.join(workDir, `dl-${crypto.randomUUID()}.mp4`);
          await this._execCliCommand(provider, [
            "resource",
            "download",
            okResources[0].resourceId,
            "--project-id",
            handle.projectId,
            "--output",
            tmpDl,
          ]);
          const dlStat = await fsp.stat(tmpDl).catch(() => null);
          if (!dlStat?.size) throw new Error("即梦 CLI 下载的视频文件为空");
          await fsp.rename(tmpDl, finalFile);
        }
        return {
          status: "completed",
          url: `file://${encodeURI(finalFile)}`,
        };
      }
      return { status: "running", progress: stateStr || "running" };
    }

    if (svc === "dreamina") {
      const st = await this._execCliCommand(provider, ["query_result", `--submit_id=${handle.legacyId}`]);
      if (st?.gen_status === "fail") {
        return { status: "failed", error: st?.fail_reason || "即梦生成失败" };
      }
      if (st?.gen_status === "success") {
        const parsed =
          typeof st.result_json === "string" ? JSON.parse(st.result_json) : st.result_json || st;
        const url =
          parsed?.video_url ||
          parsed?.url ||
          parsed?.video_urls?.[0] ||
          parsed?.videos?.[0]?.url ||
          "";
        if (!url) return { status: "failed", error: "即梦生成成功但未提取到视频链接" };
        return { status: "completed", url };
      }
      return { status: "running", progress: st?.gen_status || "running" };
    }

    throw new Error(`未知的 CLI 轮询服务类型: ${svc}`);
  }

  async cleanupCliTempToken(remoteToken) {
    if (!String(remoteToken || "").startsWith("cli:")) return;
    try {
      const handle = decodeCliToken(remoteToken);
      if (!UUID_RE.test(String(handle?.submitId || ""))) return;
      const targetDir = path.join(this.cliRuntimeRootDir, handle.submitId);
      const rel = path.relative(this.cliRuntimeRootDir, targetDir);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        await fsp.rm(targetDir, { recursive: true, force: true });
      }
    } catch {}
  }

  /**
   * 即梦画布 CLI 0 扣费官方服务器实时积分询价 (`node quote` — 仅询价、不运行不扣分！)
   * 只读复用墨鱼丸 `cli-quote-state.json` 已有的报价画布 projectId 与占位/音视频缓存资源，
   * 审片台自己维护独立 quoteNodeId 存在 cliRuntimeRootDir，绝不改动墨鱼丸 data/ 目录！
   */
  async quoteJimengVideoCredits(
    providerId,
    { model, ratio = "16:9", resolution = "720P", duration = 10, references = [], forceRefresh = false } = {}
  ) {
    const provider = this.getProvider(providerId);
    if (!provider || provider.protocol !== "cli" || (provider.cliService || "jimeng-canvas") !== "jimeng-canvas") {
      return { ok: false, supported: false };
    }
    const modelId = String(model || provider.videoModel || "").trim();
    const modelEntry = (provider.modelCatalog || []).find(
      (m) => (m.kind === "video" || m.type === "video") && m.id === modelId && Array.isArray(m.cliModes)
    );
    if (!modelEntry) return { ok: false, supported: true, reason: "未找到模型画布目录" };

    let mode;
    try {
      mode = selectJimengCanvasMode(modelEntry, "video", references);
    } catch (e) {
      return { ok: false, supported: true, reason: e?.message || "参考组合不支持" };
    }

    const dayStamp = this._getLocalDayStamp();
    const imgCount = references.filter((r) => (r?.kind || "image") === "image").length;
    const audioRefs = references.filter((r) => r?.kind === "audio");
    const videoRefs = references.filter((r) => r?.kind === "video");
    const normDur = Math.max(2, Math.round(Number(duration) || 10));
    const cacheKey = JSON.stringify({
      dayStamp, // 跨天自动失效，确保每日即梦积分/价格刷新 100% 重新向官方询价！
      providerId,
      modelId,
      mode: mode.name,
      ratio,
      resolution: String(resolution || "").toLowerCase(),
      duration: normDur,
      hasImage: imgCount > 0 ? (mode.name === "first_last_frame" ? Math.min(2, imgCount) : 1) : 0,
      audios: audioRefs.map((a) => a.url),
      videos: videoRefs.map((v) => v.url),
    });

    const QUOTE_TTL_MS = 90 * 1000;
    if (!forceRefresh) {
      const hit = this._cliQuoteCache.get(cacheKey);
      if (hit && hit.day === dayStamp && Date.now() - hit.ts < QUOTE_TTL_MS) {
        return { ...hit.result, fromCache: true };
      }
    }

    return await this._enqueueCliProfile(provider, async () => {
      if (!forceRefresh) {
        const hit2 = this._cliQuoteCache.get(cacheKey);
        if (hit2 && hit2.day === dayStamp && Date.now() - hit2.ts < QUOTE_TTL_MS) {
          return { ...hit2.result, fromCache: true };
        }
      }

      await fsp.mkdir(this.cliRuntimeRootDir, { recursive: true });
      const localStatePath = path.join(this.cliRuntimeRootDir, "review-jimeng-quote-state.json");
      let localState = {};
      try {
        if (fs.existsSync(localStatePath)) localState = JSON.parse(fs.readFileSync(localStatePath, "utf8"));
      } catch {}

      // 只读借用墨鱼丸已创建的报价专用画布 ID 与已上传缓存资源 ID（避免重复建画布和重复上传）
      const moyuwanQuotePath = path.join(path.dirname(this.settingsPath), "cli-quote-state.json");
      let mywProfile = null;
      try {
        if (fs.existsSync(moyuwanQuotePath)) {
          const parsed = JSON.parse(fs.readFileSync(moyuwanQuotePath, "utf8"));
          const pKey = JSON.stringify([provider.cliService || "jimeng-canvas", provider.cliPath || "", provider.cliProfile || "default"]);
          mywProfile = parsed?.profiles?.[pKey] || Object.values(parsed?.profiles || {})[0] || null;
        }
      } catch {}

      let projectId =
        normalizeJimengProjectId(localState.projectId) ||
        normalizeJimengProjectId(mywProfile?.projectId) ||
        "";
      if (!projectId) {
        const created = await this._execCliCommand(provider, [
          "canvas",
          "create",
          "墨鱼丸 · 实时积分报价（自动）",
          "--project-id",
          crypto.randomUUID(),
        ]);
        projectId = normalizeJimengProjectId(created?.project?.projectId || created?.projectId);
        if (!projectId) throw new Error("无法初始化即梦报价画布");
      }
      localState.projectId = projectId;
      localState.placeholders = { ...(mywProfile?.placeholders || {}), ...(localState.placeholders || {}) };
      localState.uploadedMedia = { ...(mywProfile?.uploadedMedia || {}), ...(localState.uploadedMedia || {}) };

      // 最小合法 1x1 RGB PNG 占位图（即梦 m2v 图片张数不影响秒单价，复用 1 张占位图秒级询价！）
      const TINY_PNG_B64 =
        "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAASUlEQVR4nO3PAQkAAAwCIP9/unvBhwQ2M7O7B7xJwJgEjEnAmASMSMCYBIxJwJgEjEnAmASMSMCYBIxJwJgEjEnAmASMSMCYBByfAAH/2y68AAAAAElFTkSuQmCC";
      const ensurePlaceholderId = async (slot) => {
        if (localState.placeholders[slot]) return localState.placeholders[slot];
        const rid = crypto.randomUUID();
        const tmpPng = path.join(this.cliRuntimeRootDir, `qph_${rid}.png`);
        await fsp.writeFile(tmpPng, Buffer.from(TINY_PNG_B64, "base64"));
        try {
          await this._execCliCommand(provider, [
            "resource",
            "upload",
            "--file",
            tmpPng,
            "--type",
            "image",
            "--project-id",
            projectId,
            "--resource-id",
            rid,
          ]);
          localState.placeholders[slot] = rid;
          return rid;
        } finally {
          await fsp.rm(tmpPng, { force: true }).catch(() => {});
        }
      };

      const ensureRealRefIds = async (items, kindStr) => {
        const ids = [];
        for (const r of items) {
          const { buffer, filename } = this.resolveLocalMediaBuffer(r.url);
          const sha = crypto.createHash("sha256").update(buffer).digest("hex");
          const cKey = `${kindStr}:${sha}`;
          if (localState.uploadedMedia[cKey]) {
            ids.push(localState.uploadedMedia[cKey]);
            continue;
          }
          const rid = crypto.randomUUID();
          const ext = path.extname(filename).replace(".", "") || (kindStr === "audio" ? "mp3" : "mp4");
          const tmpFp = path.join(this.cliRuntimeRootDir, `qref_${rid}.${ext}`);
          await fsp.writeFile(tmpFp, buffer);
          try {
            await this._execCliCommand(provider, [
              "resource",
              "upload",
              "--file",
              tmpFp,
              "--type",
              kindStr,
              "--project-id",
              projectId,
              "--resource-id",
              rid,
            ]);
            localState.uploadedMedia[cKey] = rid;
            ids.push(rid);
          } finally {
            await fsp.rm(tmpFp, { force: true }).catch(() => {});
          }
        }
        return ids;
      };

      const neededImgs = imgCount > 0 ? (mode.name === "first_last_frame" ? Math.min(2, imgCount) : 1) : 0;
      const imgIds = [];
      for (let i = 0; i < neededImgs; i++) {
        imgIds.push(await ensurePlaceholderId(`img512_${i + 1}`));
      }
      const vidIds = await ensureRealRefIds(videoRefs, "video");
      const audIds = await ensureRealRefIds(audioRefs, "audio");
      const allRefIds = [...imgIds, ...vidIds, ...audIds];

      const buildNodeCmd = (verb, nid) => {
        const qPrompt = allRefIds.length ? `${allRefIds.map((id) => `{{res:${id}}}`).join(" ")} 实时积分预估` : "实时积分预估";
        const args = [
          "node",
          verb,
          "video",
          "--project-id",
          projectId,
          "--node-id",
          nid,
          "--update-id",
          crypto.randomUUID(),
          "--title",
          "审片台 · 实时积分报价节点（勿手动运行）",
          "--mode",
          mode.name,
          "--model",
          modelId,
          "--prompt",
          qPrompt,
          "--count",
          "1",
        ];
        const pushFlag = (flagName, rawVal) => {
          const fSpec = (mode.flags || []).find((f) => f.flag === `--${flagName}`);
          if (!fSpec || rawVal === undefined || rawVal === null || rawVal === "") return;
          if (Array.isArray(fSpec.values) && fSpec.values.length > 0) {
            const exact = fSpec.values.find((v) => String(v).toLowerCase() === String(rawVal).toLowerCase());
            args.push(`--${flagName}`, String(exact ?? fSpec.values[0]));
            return;
          }
          if (flagName === "duration") {
            let d = Math.round(Number(rawVal) || 5);
            if (Number.isFinite(fSpec.min)) d = Math.max(fSpec.min, d);
            if (Number.isFinite(fSpec.max)) d = Math.min(fSpec.max, d);
            args.push("--duration", String(d));
            return;
          }
          args.push(`--${flagName}`, String(rawVal));
        };
        pushFlag("ratio", ratio);
        pushFlag("resolution", resolution);
        pushFlag("duration", duration);
        for (const id of allRefIds) args.push("--ref", `res:${id}`);
        return args;
      };

      let quoteNodeId = localState.reviewQuoteNodeId || "";
      if (!quoteNodeId) {
        quoteNodeId = newJimengNodeId();
        await this._execCliCommand(provider, buildNodeCmd("create", quoteNodeId), { timeoutMs: 25000 });
        localState.reviewQuoteNodeId = quoteNodeId;
      } else {
        try {
          await this._execCliCommand(provider, buildNodeCmd("edit", quoteNodeId), { timeoutMs: 25000 });
        } catch {
          quoteNodeId = newJimengNodeId();
          await this._execCliCommand(provider, buildNodeCmd("create", quoteNodeId), { timeoutMs: 25000 });
          localState.reviewQuoteNodeId = quoteNodeId;
        }
      }
      fs.writeFileSync(localStatePath, JSON.stringify(localState, null, 2));

      const qRes = await this._execCliCommand(
        provider,
        ["node", "quote", "--project-id", projectId, "--node-id", quoteNodeId],
        { timeoutMs: 25000 }
      );
      const item0 = qRes?.items?.[0];
      const credits = typeof item0?.maxCredits === "number" ? item0.maxCredits : Number(qRes?.totalMaxCredits);
      if (!Number.isFinite(credits) || credits < 0) {
        return { ok: false, supported: true, reason: "未返回有效报价" };
      }
      const modeMap = { m2v: "全能参考", first_last_frame: "首尾帧", t2v: "文生视频" };
      const out = {
        ok: true,
        supported: true,
        isOfficialQuote: true,
        credits,
        model: modelId,
        modelName: modelEntry.name || modelId,
        mode: mode.name,
        modeLabel: modeMap[mode.name] || mode.name,
        ratio,
        resolution,
        duration: normDur,
        imageCount: imgCount,
        audioCount: audioRefs.length,
        videoCount: videoRefs.length,
        dayStamp,
        queriedAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
      };
      this._cliQuoteCache.set(cacheKey, { ts: Date.now(), day: dayStamp, result: out });
      return out;
    });
  }

  /* ============================================================================
   * 实时余量与连接快查（支持每60秒自动静默刷新 + 跨天积分刷新感知 + 点击强制刷新）
   * ============================================================================ */
  async queryProvidersLiveBalance({ force = false } = {}) {
    const dayStamp = this._getLocalDayStamp();
    if (
      !force &&
      this._liveBalanceCache &&
      this._liveBalanceCache.day === dayStamp &&
      Date.now() - this._liveBalanceCache.ts < 15000
    ) {
      return { ...this._liveBalanceCache.data, fromCache: true };
    }
    if (!force && this._liveBalanceInflight) {
      return await this._liveBalanceInflight;
    }

    const run = (async () => {
      const rawProviders = this.loadProviders().filter((p) => p && p.enabled !== false);
      const bridge = this.getLiveMoyuwanBridgeInfo();
      const bridgeProxyLive = bridge ? await this._probeMoyuwanBridgeProxySupported(bridge) : false;

      // 按通道专属 Key 精准查询 Updream 余额（支持：墨鱼丸本机桥 / 独立 Key / 单账号 CLI，绝不把旧账号余额套到 Up视频2 上！）
      const parseUpdreamAccountCredits = (obj) => {
        const cr = obj?.data?.credits || obj?.credits || obj?.data || obj || {};
        const rawBal = cr.balance_credits ?? cr.balanceCredits ?? cr.balance ?? cr.available_credits;
        if (rawBal === undefined || rawBal === null || String(rawBal).trim() === "") return null;
        return {
          balance: Number(rawBal),
          frozen: Number(cr.frozen_credits ?? cr.frozenCredits ?? cr.frozen ?? 0) || 0,
          membership: String(cr.membership || cr.tier || ""),
          todayUsed: Number(cr.today_credits ?? cr.todayCredits ?? cr.today_used ?? 0) || 0,
        };
      };

      const updreamBalanceMemo = new Map();
      const queryUpdreamBalanceForProvider = async (p, auth) => {
        if (!isUpdreamProvider(p) || this.cliExecutor) return null;
        if (auth.source === "moyuwan_bridge" && bridgeProxyLive) {
          const memoKey = `bridge:${String(p.encryptedKey || p.id).slice(0, 32)}`;
          if (updreamBalanceMemo.has(memoKey)) return updreamBalanceMemo.get(memoKey);
          try {
            const base = String(p.baseUrl || "https://www.updream.cn/api").replace(/\/+$/, "");
            const accRes = await this._executeViaMoyuwanBridge(
              {
                url: `${base}/user/account`,
                method: "GET",
                headers: { Authorization: `Bearer ${BRIDGE_DELEGATED_KEY_TOKEN}` },
                timeoutMs: 6500,
              },
              p
            );
            const info = accRes?.ok ? parseUpdreamAccountCredits(accRes.json || parseCliJsonOutput(accRes.text || "")) : null;
            updreamBalanceMemo.set(memoKey, info);
            return info;
          } catch {
            updreamBalanceMemo.set(memoKey, null);
            return null;
          }
        }
        if ((auth.source === "standalone_file" || auth.source === "inline") && this.updreamBinPath && fs.existsSync(this.updreamBinPath)) {
          let rawKey = String(auth.apiKey || "").trim();
          if (rawKey.startsWith("{")) {
            try { rawKey = JSON.parse(rawKey).api_key || rawKey; } catch {}
          }
          const memoKey = `key:${rawKey.slice(0, 16)}`;
          if (updreamBalanceMemo.has(memoKey)) return updreamBalanceMemo.get(memoKey);
          try {
            const { stdout } = await execFileAsync(this.updreamBinPath, ["auth", "status"], {
              timeout: 6500,
              env: { ...process.env, UPDREAM_API_KEY: rawKey },
            });
            const parsed = parseCliJsonOutput(stdout);
            const info = parsed?.ok && parsed?.data?.authenticated ? parseUpdreamAccountCredits(parsed) : null;
            updreamBalanceMemo.set(memoKey, info);
            return info;
          } catch {
            updreamBalanceMemo.set(memoKey, null);
            return null;
          }
        }
        if (auth.source === "updream_cli" && this.updreamBinPath && fs.existsSync(this.updreamBinPath)) {
          if (updreamBalanceMemo.has("cli")) return updreamBalanceMemo.get("cli");
          try {
            const { stdout } = await execFileAsync(this.updreamBinPath, ["auth", "status"], { timeout: 6500 });
            const parsed = parseCliJsonOutput(stdout);
            const info = parsed?.ok && parsed?.data?.authenticated ? parseUpdreamAccountCredits(parsed) : null;
            updreamBalanceMemo.set("cli", info);
            return info;
          } catch {
            updreamBalanceMemo.set("cli", null);
            return null;
          }
        }
        return null;
      };

      const items = await Promise.all(
        rawProviders.map(async (p) => {
          const auth = this.resolveProviderAuthInfo(p);
          let balanceNote = "第三方 API 按单计费（已就绪）";
          let liveCredits = null;
          let frozenCredits = 0;
          let todayUsedCredits = 0;

          if (p.protocol === "cli") {
            try {
              const svc = p.cliService || "jimeng-canvas";
              const cmd = svc === "jimeng-canvas" ? ["auth", "account"] : svc === "dreamina" ? ["user_credit"] : ["account", "info"];
              const acc = await this._execCliCommand(p, cmd, { timeoutMs: 7000 });
              const rawCr =
                acc?.total_credit ??
                acc?.availableCredits ??
                acc?.credits?.available ??
                acc?.remainingCredits ??
                acc?.creditBalance;
              if (rawCr !== undefined && rawCr !== null && String(rawCr).trim() !== "") {
                liveCredits = Number(rawCr);
                balanceNote = `CLI OAuth 已登录 · 今日可用余量 ${liveCredits.toLocaleString("zh-CN")} 积分`;
              } else {
                balanceNote = `CLI OAuth 已登录 (${svc})`;
              }
            } catch (e) {
              balanceNote = `CLI 本地直连通道 (${e?.message ? String(e.message).slice(0, 38) : p.cliService || "jimeng"})`;
            }
          } else if (isUpdreamProvider(p) && auth.ready) {
            const updreamLiveInfo = await queryUpdreamBalanceForProvider(p, auth);
            if (updreamLiveInfo) {
              liveCredits = updreamLiveInfo.balance;
              frozenCredits = updreamLiveInfo.frozen || 0;
              todayUsedCredits = updreamLiveInfo.todayUsed || 0;
              balanceNote =
                `${updreamLiveInfo.membership ? updreamLiveInfo.membership + " 会员 · " : ""}` +
                `可用余量 ${Number(liveCredits ?? 0).toLocaleString("zh-CN")} 积分` +
                `${frozenCredits > 0 ? `（任务冻结 ${frozenCredits.toLocaleString("zh-CN")}）` : ""}` +
                `${todayUsedCredits > 0 ? ` · 今日已用 ${todayUsedCredits.toLocaleString("zh-CN")}` : ""}`;
            } else if (auth.source === "moyuwan_bridge") {
              balanceNote = `通过墨鱼丸本机桥 (127.0.0.1:${bridge?.port}) 直通该通道专属账号`;
            }
          } else if (auth.source === "moyuwan_bridge_restart_required") {
            balanceNote = "检测到新账号密钥：请重启一次墨鱼丸工作台激活桥接（或在右上角 🔑 绑定独立 Key），已拦截防误扣旧账号";
          } else if (!auth.ready) {
            balanceNote = p.encryptedKey
              ? "墨鱼丸已存密钥（打开墨鱼丸即自动接通，也可点右侧可选绑离线Key）"
              : "尚未配置密钥";
          } else if (auth.source === "moyuwan_bridge") {
            balanceNote = `通过墨鱼丸本机桥 (127.0.0.1:${bridge?.port}) 自动共享连接`;
          }

          return {
            id: p.id,
            name: p.name,
            protocol: p.protocol,
            cliService: p.cliService || "",
            isUpdream: isUpdreamProvider(p),
            ready: auth.ready,
            authSource: auth.source,
            authLabel: auth.label,
            hasStandaloneKey: auth.ready,
            hasMoyuwanEncKey: Boolean(p.encryptedKey),
            liveCredits,
            frozenCredits,
            todayUsedCredits,
            balanceNote,
          };
        })
      );

      const jimengItem = items.find((x) => x.protocol === "cli" && typeof x.liveCredits === "number");
      // 优先展示「视频」类 Updream 通道（如 Up视频2）的真实余额与激活状态
      const updreamVideoFirst = [...items]
        .filter((x) => x.isUpdream)
        .sort((a, b) => (/视频|video/i.test(b.name) ? 1 : 0) - (/视频|video/i.test(a.name) ? 1 : 0));
      const updreamItem = updreamVideoFirst.find((x) => typeof x.liveCredits === "number") || updreamVideoFirst[0] || null;

      const payload = {
        ok: true,
        dayStamp,
        moyuwanBridgeOnline: Boolean(bridge),
        moyuwanBridgeProxyLive: bridgeProxyLive,
        checkedAt: new Date().toLocaleTimeString("zh-CN", { hour12: false }),
        summary: {
          jimengProviderId: jimengItem?.id || "",
          jimengCredits: jimengItem ? jimengItem.liveCredits : null,
          updreamProviderName: updreamItem?.name || "",
          updreamAuthSource: updreamItem?.authSource || "",
          updreamCredits: typeof updreamItem?.liveCredits === "number" ? updreamItem.liveCredits : null,
          updreamFrozen: updreamItem ? updreamItem.frozenCredits : 0,
          updreamTodayUsed: updreamItem ? updreamItem.todayUsedCredits : 0,
        },
        items,
      };
      this._liveBalanceCache = { ts: Date.now(), day: dayStamp, data: payload };
      return payload;
    })();

    this._liveBalanceInflight = run;
    try {
      return await run;
    } finally {
      if (this._liveBalanceInflight === run) this._liveBalanceInflight = null;
    }
  }

  /* ============================================================================
   * TS v2 适配器编译、HTTP 执行与墨鱼丸本机桥零泄密代理
   * ============================================================================ */
  compileAdapter(provider) {
    if (!provider?.adapterSource) {
      throw new Error(`服务商 ${provider?.name || provider?.id} 不包含 TS v2 adapterSource`);
    }
    const key = crypto.createHash("sha256").update(provider.adapterSource).digest("hex");
    if (this._compiledCache.has(key)) return this._compiledCache.get(key);

    let js = moduleApi.stripTypeScriptTypes(provider.adapterSource, { mode: "transform" });
    js = js.replace(/export\s+default\s+/, "module.exports = ");

    const sandbox = {
      module: { exports: {} },
      exports: {},
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      Buffer,
      crypto: crypto.webcrypto,
      console,
      Math,
      Date,
      JSON,
      RegExp,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Promise,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Error,
      TypeError,
      RangeError,
      Uint8Array,
      ArrayBuffer,
      DataView,
    };
    vm.runInNewContext(js, sandbox, { timeout: 2000 });
    const mod = sandbox.module.exports;
    if (!mod || typeof mod.generate !== "function") {
      throw new Error(`服务商 ${provider.name} 插件编译后缺少 generate() 方法`);
    }
    this._compiledCache.set(key, mod);
    return mod;
  }

  resolveLocalMediaBuffer(sourceUrl) {
    if (String(sourceUrl).startsWith("studio-media://local/")) {
      const filename = path.basename(new URL(sourceUrl).pathname);
      const dirs = [this.moyuwanMediaDir, ...this.extraLocalMediaDirs].filter(Boolean);
      for (const dir of dirs) {
        const cand = path.join(dir, filename);
        if (fs.existsSync(cand)) {
          const buf = fs.readFileSync(cand);
          if (buf.length > 32 * 1024 * 1024) throw new Error(`素材超过 32 MB: ${filename}`);
          return { buffer: buf, filename, mimeType: guessMimeType(filename) };
        }
      }
      throw new Error(`找不到本地参考素材文件: ${filename}`);
    }
    if (String(sourceUrl).startsWith("data:")) {
      const m = /^data:([^;,]+)?;base64,([\s\S]*)$/.exec(sourceUrl);
      if (!m) throw new Error("无效的 data URL");
      const buf = Buffer.from(m[2], "base64");
      return { buffer: buf, filename: "inline-media", mimeType: m[1] || "application/octet-stream" };
    }
    throw new Error(`不支持的本地素材协议: ${sourceUrl}`);
  }

  _buildAdapterContext(provider) {
    const self = this;
    const resolvedKey = this.resolveProviderApiKey(provider);
    return {
      apiKey: resolvedKey,
      baseUrl: provider.baseUrl || provider.endpoint || "",
      hmac(algorithm, key, value, encoding = "hex") {
        return crypto.createHmac(algorithm, key).update(value).digest(encoding);
      },
      hash(algorithm, value, encoding = "hex") {
        return crypto.createHash(algorithm).update(value).digest(encoding);
      },
      randomUUID() {
        return crypto.randomUUID();
      },
      base64(inputBytes) {
        if (typeof inputBytes === "string") return Buffer.from(inputBytes, "utf8").toString("base64");
        return Buffer.from(inputBytes).toString("base64");
      },
      bytes(base64Str) {
        return new Uint8Array(Buffer.from(String(base64Str || ""), "base64"));
      },
      sleep(ms) {
        return new Promise((r) => setTimeout(r, Math.min(Number(ms || 0), 30000)));
      },
      async asset(source) {
        const { buffer, filename, mimeType } = self.resolveLocalMediaBuffer(source);
        return {
          data: buffer.toString("base64"),
          mimeType,
          name: filename,
        };
      },
      async publicUrl(_source) {
        throw new Error("当前适配器使用本地上传模式；如需公网直链请先配置 OSS");
      },
      async http(req) {
        let uploadFileSha = null;
        let uploadMime = "";
        const normalizedFiles = Array.isArray(req.files)
          ? req.files.map((item) => ({
              field: item?.field || "file",
              source: typeof item === "string" ? item : item?.source || item?.url || "",
              filename: item?.filename || item?.name || "",
            }))
          : req.files && typeof req.files === "object"
            ? Object.entries(req.files).map(([field, fSpec]) => ({
                field,
                source: typeof fSpec === "string" ? fSpec : fSpec?.source || fSpec?.url || "",
                filename: fSpec?.filename || fSpec?.name || "",
              }))
            : [];

        if (normalizedFiles.length === 1 && normalizedFiles[0].source.startsWith("studio-media://local/")) {
          const { buffer, mimeType } = self.resolveLocalMediaBuffer(normalizedFiles[0].source);
          uploadFileSha = crypto.createHash("sha256").update(buffer).digest("hex");
          uploadMime = mimeType;
          if (self.store) {
            const cachedUrl = self.store.getCachedUploadUrl(provider.id, uploadFileSha);
            if (cachedUrl) {
              self.uploadStats.cacheHits++;
              const rawText = JSON.stringify({ code: 0, data: { url: cachedUrl }, url: cachedUrl });
              return { ok: true, status: 200, headers: {}, text: rawText, json: JSON.parse(rawText) };
            }
          }
        }

        let response;
        if (self.httpTransport) {
          response = await self.httpTransport(req, { provider, resolveMedia: (u) => self.resolveLocalMediaBuffer(u) });
        } else {
          if (!self.allowLiveNetwork) {
            throw new Error("SAFETY_LOCK: 沙盒默认禁止真实外网扣费请求 (allowLiveNetwork=false)");
          }
          response = await self._executeRealFetch(req, provider);
        }

        if (uploadFileSha && response.ok && response.json && self.store) {
          const remoteUrl = response.json?.data?.url || response.json?.url || null;
          if (typeof remoteUrl === "string" && remoteUrl.startsWith("http")) {
            self.uploadStats.networkUploads++;
            self.store.setCachedUploadUrl(provider.id, uploadFileSha, remoteUrl, uploadMime);
          }
        } else if (uploadFileSha && response.ok) {
          self.uploadStats.networkUploads++;
        }

        return response;
      },
    };
  }

  _requestUsesDelegatedBridgeToken(req) {
    try {
      return JSON.stringify({
        url: req.url,
        query: req.query,
        headers: req.headers,
        json: req.json,
        form: req.form,
        body: typeof req.body === "string" ? req.body : "",
      }).includes(BRIDGE_DELEGATED_KEY_TOKEN);
    } catch {
      return false;
    }
  }

  /**
   * 通过墨鱼丸本机 `.runtime-bridge.json` 代理请求（密钥在墨鱼丸进程内注入并校验目标域名，0 密钥外泄）
   */
  async _executeViaMoyuwanBridge(req, provider) {
    const bridge = this.getLiveMoyuwanBridgeInfo();
    if (!bridge) {
      throw new Error(`服务商「${provider?.name || provider?.id}」依赖墨鱼丸本机桥连接，请保持墨鱼丸开启`);
    }

    // 将本地 studio-media:// 文件转为内联 base64 文件项传给本机 127.0.0.1 桥
    let serializedFiles = undefined;
    if (req.files && (Array.isArray(req.files) ? req.files.length > 0 : Object.keys(req.files).length > 0)) {
      const rawItems = Array.isArray(req.files)
        ? req.files.map((it) => ({
            field: it?.field || "file",
            src: typeof it === "string" ? it : it?.source || it?.url || "",
            dataBase64: it?.data || "",
            contentType: it?.contentType || "",
            filename: it?.filename || it?.name || "",
          }))
        : Object.entries(req.files).map(([field, fSpec]) => ({
            field,
            src: typeof fSpec === "string" ? fSpec : fSpec?.source || fSpec?.url || "",
            dataBase64: fSpec?.data || "",
            contentType: fSpec?.contentType || "",
            filename: fSpec?.filename || fSpec?.name || "",
          }));
      serializedFiles = rawItems.map((item) => {
        if (item.src) {
          const { buffer, filename, mimeType } = this.resolveLocalMediaBuffer(item.src);
          return {
            field: item.field,
            dataBase64: buffer.toString("base64"),
            contentType: item.contentType || mimeType,
            filename: item.filename || filename,
          };
        }
        return item;
      });
    }

    const bridgeResp = await fetch(`http://127.0.0.1:${bridge.port}/providers/proxy-http`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": bridge.token,
      },
      body: JSON.stringify({
        providerId: provider.id,
        req: {
          url: req.url,
          method: req.method || "GET",
          query: req.query,
          headers: req.headers,
          json: req.json,
          form: req.form,
          files: serializedFiles,
          body: typeof req.body === "string" ? req.body : undefined,
          bodyBase64:
            req.bodyBase64 ||
            (req.body && typeof req.body !== "string"
              ? Buffer.from(
                  ArrayBuffer.isView(req.body) && !Buffer.isBuffer(req.body)
                    ? Buffer.from(req.body.buffer, req.body.byteOffset, req.body.byteLength)
                    : req.body
                ).toString("base64")
              : undefined),
          timeoutMs: req.timeoutMs || 45000,
        },
      }),
      signal: AbortSignal.timeout(Number(req.timeoutMs || 45000) + 5000),
    });

    if (bridgeResp.status === 404) {
      throw new Error(
        `墨鱼丸本机桥已升级新通道代理，请重启一次墨鱼丸工作台以激活「${provider.name}」免填 Key 直通`
      );
    }
    const payload = await bridgeResp.json();
    if (!payload?.proxied) {
      throw new Error(payload?.error || `墨鱼丸本机桥代理失败 (HTTP ${bridgeResp.status})`);
    }
    return payload.response;
  }

  async _executeRealFetch(req, provider = null) {
    if (provider && this._requestUsesDelegatedBridgeToken(req)) {
      return await this._executeViaMoyuwanBridge(req, provider);
    }

    let url = String(req.url || "");
    if (req.query && typeof req.query === "object") {
      const u = new URL(url);
      for (const [k, v] of Object.entries(req.query)) {
        if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
      }
      url = u.toString();
    }
    const headers = { ...(req.headers || {}) };
    let body;

    if (req.files && (Array.isArray(req.files) ? req.files.length > 0 : Object.keys(req.files).length > 0)) {
      const fd = new FormData();
      for (const [k, v] of Object.entries(req.form || {})) {
        if (v !== undefined && v !== null) fd.append(k, String(v));
      }
      const fileItems = Array.isArray(req.files)
        ? req.files.map((it) => ({
            field: it?.field || "file",
            src: typeof it === "string" ? it : it?.source || it?.url || "",
            dataBase64: it?.data || "",
            contentType: it?.contentType || "",
            filename: it?.filename || it?.name || "",
          }))
        : Object.entries(req.files).map(([field, fSpec]) => ({
            field,
            src: typeof fSpec === "string" ? fSpec : fSpec?.source || fSpec?.url || "",
            dataBase64: fSpec?.data || "",
            contentType: fSpec?.contentType || "",
            filename: fSpec?.filename || fSpec?.name || "",
          }));
      for (const item of fileItems) {
        if (item.src) {
          const { buffer, filename, mimeType } = this.resolveLocalMediaBuffer(item.src);
          fd.append(item.field, new Blob([buffer], { type: item.contentType || mimeType }), item.filename || filename);
        } else if (item.dataBase64) {
          const buf = Buffer.from(item.dataBase64, "base64");
          if (buf.length > 32 * 1024 * 1024) throw new Error("上传素材超过 32 MB");
          fd.append(item.field, new Blob([buf], { type: item.contentType || "application/octet-stream" }), item.filename || "upload.bin");
        }
      }
      for (const hk of Object.keys(headers)) {
        if (hk.toLowerCase() === "content-type") delete headers[hk];
      }
      body = fd;
    } else if (req.json !== undefined) {
      body = JSON.stringify(req.json);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["Content-Type"] = "application/json";
      }
    } else if (req.form !== undefined) {
      body = new URLSearchParams(
        Object.entries(req.form).reduce((acc, [k, v]) => {
          if (v !== undefined && v !== null) acc[k] = String(v);
          return acc;
        }, {})
      );
    } else if (req.bodyBase64 !== undefined) {
      body = Buffer.from(String(req.bodyBase64), "base64");
    } else if (req.body !== undefined && req.body !== null) {
      body =
        ArrayBuffer.isView(req.body) && !Buffer.isBuffer(req.body)
          ? Buffer.from(req.body.buffer, req.body.byteOffset, req.body.byteLength)
          : req.body;
    }

    const res = await fetch(url, {
      method: req.method || "GET",
      headers,
      body,
      signal: AbortSignal.timeout(Number(req.timeoutMs || 45000)),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const outHeaders = {};
    res.headers.forEach((val, key) => {
      outHeaders[key] = val;
    });
    return { ok: res.ok, status: res.status, headers: outHeaders, text, json };
  }

  async _prepareReferencesForTransport(mod, references = []) {
    if (!Array.isArray(references) || references.length === 0) return [];
    const transportRules = mod?.video?.reference_transport || mod?.defaults?.video?.reference_transport || {};
    const out = [];
    for (const ref of references) {
      const mode = transportRules[ref.kind] || "local";
      if (mode === "url" && String(ref.url || "").startsWith("studio-media://")) {
        const publicHttpsUrl = await this._resolvePublicOssUrl(ref.url);
        out.push({ ...ref, url: publicHttpsUrl });
      } else {
        out.push(ref);
      }
    }
    return out;
  }

  async _resolvePublicOssUrl(sourceUrl) {
    if (!this.allowLiveNetwork && this.httpTransport) {
      const fname = path.basename(new URL(sourceUrl).pathname);
      return `https://oss-mock.studio.test/${encodeURIComponent(fname)}`;
    }
    const oss = this._settingsCache?.oss;
    if (!oss || !oss.bucket || !oss.accessKeyId) {
      throw new Error("该通道视频参考素材要求公网 HTTPS 链接（reference_transport=url），请先在墨鱼丸设置中配置 OSS");
    }
    throw new Error("OSS 直传模块待绑定线上 OSS 凭证");
  }

  static extractCompletedMediaFromResult(res) {
    if (!res || typeof res !== "object") return null;
    const directUrl =
      res.url ||
      res.urls?.[0] ||
      res.results?.[0]?.url ||
      (res.base64 ? `data:${res.mimeType || "video/mp4"};base64,${res.base64}` : "");
    if (!directUrl) return null;
    return {
      url: directUrl,
      headers: res.headers && typeof res.headers === "object" ? res.headers : undefined,
    };
  }

  saveProviderApiKey(providerId, apiKey) {
    if (!this.providerKeysPath) throw new Error("未配置审片台独立密钥文件路径");
    fs.mkdirSync(path.dirname(this.providerKeysPath), { recursive: true });
    let existing = {};
    if (fs.existsSync(this.providerKeysPath)) {
      try {
        existing = JSON.parse(fs.readFileSync(this.providerKeysPath, "utf8"));
      } catch {}
    }
    if (apiKey && String(apiKey).trim()) {
      existing[providerId] = String(apiKey).trim();
    } else {
      delete existing[providerId];
    }
    fs.writeFileSync(this.providerKeysPath, JSON.stringify(existing, null, 2), { mode: 0o600 });
    this._liveBalanceCache = null;
    return true;
  }

  /**
   * 提交视频生成请求（自动分流 `protocol === "cli"` 即梦画布 CLI 与 `protocol === "adapter"` TS v2 插件）
   */
  async submitVideo(providerId, submissionInput) {
    await this._probeMoyuwanBridgeProxySupported();
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error(`未找到服务商配置: ${providerId}`);

    if (provider.protocol === "cli") {
      return await this._submitCliVideo(provider, submissionInput);
    }

    const mod = this.compileAdapter(provider);
    const ctx = this._buildAdapterContext(provider);

    const resolvedKey = this.resolveProviderApiKey(provider);
    if (!resolvedKey) {
      throw new Error(
        `服务商「${provider.name}」尚未就绪：请保持墨鱼丸开启以自动共享通道（或在墨鱼丸中配置该通道密钥）`
      );
    }
    const preparedRefs = await this._prepareReferencesForTransport(mod, submissionInput.references || []);
    const safeParams = submissionInput.params || submissionInput.parameters || {};
    const inputWithConfig = {
      request: {},
      ...submissionInput,
      references: preparedRefs,
      params: safeParams,
      parameters: submissionInput.parameters || safeParams,
      apiKey: resolvedKey,
      baseUrl: provider.baseUrl || provider.endpoint || "",
    };

    const result = await mod.generate(inputWithConfig, ctx);
    if (result?.status === "failed") {
      throw new Error(result.error || result.message || `服务商 ${provider.name} 返回生成失败`);
    }
    if (result?.status === "completed") {
      const media = AdapterRuntimeHost.extractCompletedMediaFromResult(result);
      if (media?.url) {
        return {
          immediateCompleted: true,
          videoUrl: media.url,
          downloadHeaders: media.headers,
          remoteToken: encodeTsv2Token({ id: "immediate", kind: "video" }, inputWithConfig),
        };
      }
    }

    const rawTask = result?.task && typeof result.task === "object" ? result.task : null;
    const canonicalId = String(
      rawTask?.id ||
        rawTask?.remote_id ||
        rawTask?.request_id ||
        rawTask?.taskId ||
        rawTask?.video_id ||
        result?.id ||
        result?.task_id ||
        ""
    ).trim();

    if (!canonicalId && (!rawTask || Object.keys(rawTask).length === 0)) {
      throw new Error(`服务商 ${provider.name} 未返回有效的远端任务句柄`);
    }

    const taskObj = rawTask ? { kind: "video", ...rawTask } : { id: canonicalId, kind: "video" };
    return {
      immediateCompleted: false,
      taskId: canonicalId || JSON.stringify(taskObj),
      remoteToken: encodeTsv2Token(taskObj, inputWithConfig),
    };
  }

  /**
   * 轮询视频任务进度（兼容 `cli:` 即梦画布令牌与 `tsv2:` 插件令牌）
   */
  async pollVideo(providerId, remoteToken) {
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error(`未找到服务商配置: ${providerId}`);

    if (provider.protocol === "cli" || String(remoteToken || "").startsWith("cli:")) {
      return await this._pollCliVideo(provider, remoteToken);
    }

    const mod = this.compileAdapter(provider);
    const ctx = this._buildAdapterContext(provider);
    const { task, input } = decodeTsv2Token(remoteToken);
    const resolvedKey = this.resolveProviderApiKey(provider);
    const safeParams = input?.params || input?.parameters || {};
    const inputWithConfig = {
      request: {},
      ...input,
      params: safeParams,
      parameters: input?.parameters || safeParams,
      apiKey: resolvedKey || input?.apiKey || "",
      baseUrl: provider.baseUrl || provider.endpoint || "",
    };
    const res = await mod.poll(task, inputWithConfig, ctx);
    if (res?.status === "completed") {
      const media = AdapterRuntimeHost.extractCompletedMediaFromResult(res);
      if (media) {
        return { ...res, url: media.url, downloadHeaders: media.headers };
      }
    }
    return res;
  }
}
