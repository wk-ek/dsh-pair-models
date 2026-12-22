/**
 * 仅执行报告审阅（Report review only）—— 0.6.0 新增模块。
 *
 * 安全边界：
 * - 执行模型（DS 直接子代理）用 `report_register` 显式登记一段文本；
 *   工具不读取任何路径，不接受目录/glob，也不使用插件的文件系统权限。
 * - 登记内容只支持两种：Markdown 正文，或内联 base64 的 DOCX 字节。
 * - DOCX 在内存中解包：限制条目数、单条/总解压大小、压缩比；拒绝宏、
 *   OLE/ActiveX/嵌入对象、外部关系、DOCTYPE/ENTITY，只抽取正文段落和表格。
 * - 登记时绑定 `exec.agent` 的真实身份：必须是插件配置的执行模型的直接子代理
 *   （origin=subagent、delegationDepth=1），父会话必须真实存活、是顶层主管，
 *   并且运行时的 `agents.isOwnedBy(child, parent)` 为真。
 * - 读取时只允许顶层主管，且读取者会话 id 必须等于登记时绑定的父会话 id。
 * - 报告保存在进程内 Map，登记后冻结，TTL 到期即失效；不跨重启持久化。
 */
import { createHash, randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import {
  DEFAULT_PAIR,
  REPORT_READ_TOOL,
  agentRoute,
  isExecutorRoute,
} from "./supervisor-policy.mjs";

export const REPORT_REGISTER_TOOL = "report_register";
export { REPORT_READ_TOOL };

export const REPORT_LIMITS = Object.freeze({
  maxMarkdownChars: 200_000,
  maxMarkdownBytes: 512 * 1024,
  maxDocxBytes: 2 * 1024 * 1024,
  maxZipEntries: 512,
  maxEntryBytes: 4 * 1024 * 1024,
  maxUnzipBytes: 16 * 1024 * 1024,
  maxCompressionRatio: 200,
  maxReportChars: 200_000,
  defaultTtlMs: 20 * 60_000,
  defaultMaxPerSession: 32,
  defaultPageChars: 4_000,
  minPageChars: 500,
  maxPageChars: 8_000,
});

const UTF8 = new TextDecoder("utf-8", { fatal: true });
const HANDLE_RE = /^rep_[A-Za-z0-9_-]{16,64}$/u;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value, min, max, fallback) {
  if (!Number.isSafeInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function asText(value) {
  return typeof value === "string" ? value : "";
}

/**
 * 解析插件配置。默认关闭；只有显式 `reportReview.enabled === true`
 * （或 `reportReview: true`）才注册工具。
 * @param {any} config
 */
export function resolveReportOptions(config) {
  const raw = isRecord(config?.reportReview)
    ? config.reportReview
    : config?.reportReview === true
      ? {}
      : {};
  const enabled = config?.reportReview === true || raw.enabled === true
    || config?.reportReviewEnabled === true;
  const ttlMinutes = clampInt(
    raw.ttlMinutes ?? config?.reportTtlMinutes,
    1,
    120,
    20,
  );
  const maxPerSession = clampInt(
    raw.maxPerSession ?? config?.reportMaxPerSession,
    1,
    200,
    REPORT_LIMITS.defaultMaxPerSession,
  );
  const pageChars = clampInt(
    raw.pageChars ?? config?.reportPageChars,
    REPORT_LIMITS.minPageChars,
    REPORT_LIMITS.maxPageChars,
    REPORT_LIMITS.defaultPageChars,
  );
  return {
    enabled,
    ttlMs: ttlMinutes * 60_000,
    maxPerSession,
    pageChars,
    limits: REPORT_LIMITS,
  };
}

function sessionHeader(agent) {
  const header = agent?.session?.header;
  return isRecord(header) ? header : undefined;
}

/**
 * 校验登记者：真实执行模型直接子代理，且父会话是真实存活的顶层主管。
 * 任何未知/伪造/过期身份都拒绝。
 * @param {any} ctx - 插件上下文，需要 ctx.agents。
 * @param {any} child - 工具执行时的 exec.agent。
 * @param {ReturnType<import("./supervisor-policy.mjs").resolvePairConfig>} [pair]
 */
export function verifyChildIdentity(ctx, child, pair = DEFAULT_PAIR) {
  const header = sessionHeader(child);
  if (!header) throw new Error("报告登记被拒绝：缺少会话头，无法验证执行者身份。");
  const childId = asText(child?.id);
  const sessionId = asText(child?.session?.id);
  const headerId = asText(header.id);
  if (!childId || childId !== sessionId || childId !== headerId) {
    throw new Error("报告登记被拒绝：执行者会话 id 不一致。");
  }
  if (header.origin !== "subagent") {
    throw new Error("报告登记被拒绝：只有受委派的子代理可以登记报告。");
  }
  if (header.delegationDepth !== 1) {
    throw new Error("报告登记被拒绝：只有直接子代理（delegationDepth=1）可以登记报告，嵌套代理不允许。");
  }
  const parentSessionId = asText(header.parentSession);
  if (!parentSessionId) {
    throw new Error("报告登记被拒绝：执行者没有 durable parentSession。");
  }
  const route = agentRoute(child);
  if (!isExecutorRoute(route, pair)) {
    throw new Error(`报告登记被拒绝：执行者不是配置的执行模型 ${pair.executor.provider}/${pair.executor.model}。`);
  }

  const agents = ctx?.agents;
  if (!agents || typeof agents.get !== "function" || typeof agents.isOwnedBy !== "function") {
    throw new Error("报告登记被拒绝：宿主 agent 注册表不可用，无法验证父子关系。");
  }
  const parent = agents.get(parentSessionId);
  if (!parent) {
    throw new Error("报告登记被拒绝：父主管会话不在当前运行时中，无法验证。");
  }
  if (asText(parent.id) !== parentSessionId || asText(parent.session?.id) !== parentSessionId) {
    throw new Error("报告登记被拒绝：父会话 id 不一致。");
  }
  if (agents.isOwnedBy(childId, parent) !== true) {
    throw new Error("报告登记被拒绝：执行者不是该父会话的运行时直接子代理。");
  }
  const parentHeader = sessionHeader(parent);
  if (!parentHeader) throw new Error("报告登记被拒绝：父会话缺少会话头。");
  if (parentHeader.origin === "subagent" || (parentHeader.delegationDepth ?? 0) !== 0) {
    throw new Error("报告登记被拒绝：父会话不是顶层会话。");
  }
  return { childId, parentSessionId, parent };
}

/**
 * 校验读取者：顶层主管。
 * @param {any} reader - 工具执行时的 exec.agent。
 */
export function verifySupervisorIdentity(reader) {
  const header = sessionHeader(reader);
  if (!header) throw new Error("读取报告被拒绝：缺少会话头，无法验证主管身份。");
  const id = asText(reader?.id);
  if (!id || id !== asText(reader?.session?.id) || id !== asText(header.id)) {
    throw new Error("读取报告被拒绝：主管会话 id 不一致。");
  }
  if (header.origin === "subagent" || (header.delegationDepth ?? 0) !== 0) {
    throw new Error("读取报告被拒绝：只有顶层主管可以读取报告。");
  }
  return { parentSessionId: id };
}

function normalizeTitle(raw) {
  const text = asText(raw)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!text) return "执行报告";
  return text.length <= 120 ? text : `${text.slice(0, 119)}…`;
}

/**
 * 规范化 Markdown 正文：统一换行、去掉控制字符、限制字符与字节。
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeMarkdown(raw) {
  if (typeof raw !== "string") {
    throw new Error("报告登记被拒绝：format=md 时必须提供字符串 text。");
  }
  let text = raw.replace(/\r\n?/gu, "\n").replace(/\u0000/gu, "");
  text = text.replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, "");
  text = text.replace(/[ \t]+\n/gu, "\n").replace(/\n{4,}/gu, "\n\n\n").trim();
  if (!text) throw new Error("报告登记被拒绝：报告正文为空。");
  if (text.length > REPORT_LIMITS.maxMarkdownChars) {
    throw new Error(`报告登记被拒绝：Markdown 超过 ${REPORT_LIMITS.maxMarkdownChars} 字符上限。`);
  }
  if (Buffer.byteLength(text, "utf8") > REPORT_LIMITS.maxMarkdownBytes) {
    throw new Error(`报告登记被拒绝：Markdown 超过 ${REPORT_LIMITS.maxMarkdownBytes} 字节上限。`);
  }
  return text;
}

function decodeUtf8(buffer, label) {
  try {
    return UTF8.decode(buffer);
  } catch {
    throw new Error(`报告登记被拒绝：${label} 不是合法 UTF-8。`);
  }
}

function ensureBounds(buffer, offset, length, label) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length)
    || offset < 0 || length < 0 || offset + length > buffer.length) {
    throw new Error(`报告登记被拒绝：DOCX ${label} 越界或损坏。`);
  }
}

function findEndOfCentralDirectory(buffer) {
  if (buffer.length < 22) {
    throw new Error("报告登记被拒绝：DOCX/ZIP 字节过短。");
  }
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= min; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  throw new Error("报告登记被拒绝：DOCX/ZIP 缺少中央目录结束记录。");
}

function zipEntryName(buffer, offset, length) {
  const name = decodeUtf8(buffer.subarray(offset, offset + length), "ZIP 条目名");
  if (!name || name.includes("\u0000") || name.startsWith("/") || name.includes("\\")
    || /^[A-Za-z]:/u.test(name) || name.split("/").includes("..")) {
    throw new Error("报告登记被拒绝：DOCX 含非法 ZIP 条目路径。");
  }
  return name;
}

/**
 * 读取 ZIP 中央目录；不落盘，不跟随任何外部引用。
 * @param {Buffer} buffer
 */
export function readZipDirectory(buffer) {
  const eocd = findEndOfCentralDirectory(buffer);
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const entriesThisDisk = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || cdDisk !== 0 || entriesThisDisk !== totalEntries) {
    throw new Error("报告登记被拒绝：不支持分卷 DOCX/ZIP。");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("报告登记被拒绝：不支持 ZIP64 DOCX。");
  }
  if (totalEntries === 0 || totalEntries > REPORT_LIMITS.maxZipEntries) {
    throw new Error(`报告登记被拒绝：DOCX 条目数超过 ${REPORT_LIMITS.maxZipEntries} 上限。`);
  }
  ensureBounds(buffer, cdOffset, cdSize, "中央目录");
  const entries = new Map();
  let totalUncompressed = 0;
  let cursor = cdOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    ensureBounds(buffer, cursor, 46, "中央目录条目");
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("报告登记被拒绝：DOCX 中央目录条目签名损坏。");
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const diskStart = buffer.readUInt16LE(cursor + 34);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    ensureBounds(buffer, cursor + 46, nameLength, "条目名");
    const name = zipEntryName(buffer, cursor + 46, nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (diskStart !== 0) throw new Error("报告登记被拒绝：不支持分卷 DOCX/ZIP。");
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      throw new Error("报告登记被拒绝：DOCX 含加密条目。");
    }
    if (method !== 0 && method !== 8) {
      throw new Error(`报告登记被拒绝：DOCX 使用了不支持的压缩方法 ${method}。`);
    }
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff) {
      throw new Error("报告登记被拒绝：不支持 ZIP64 DOCX。");
    }
    if (uncompressedSize > REPORT_LIMITS.maxEntryBytes) {
      throw new Error(`报告登记被拒绝：DOCX 单个条目超过 ${REPORT_LIMITS.maxEntryBytes} 字节。`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > REPORT_LIMITS.maxUnzipBytes) {
      throw new Error(`报告登记被拒绝：DOCX 解压总量超过 ${REPORT_LIMITS.maxUnzipBytes} 字节。`);
    }
    if (uncompressedSize > 64 * 1024 && compressedSize > 0
      && uncompressedSize / compressedSize > REPORT_LIMITS.maxCompressionRatio) {
      throw new Error("报告登记被拒绝：DOCX 压缩比异常，疑似压缩炸弹。");
    }
    const lower = name.toLowerCase();
    if (entries.has(lower)) {
      throw new Error("报告登记被拒绝：DOCX 含重名条目。");
    }
    entries.set(lower, {
      name,
      lower,
      method,
      flags,
      compressedSize,
      uncompressedSize,
      localOffset,
    });
  }
  if (cursor > cdOffset + cdSize) {
    throw new Error("报告登记被拒绝：DOCX 中央目录尺寸不一致。");
  }
  return { entries, totalUncompressed };
}

/**
 * 解压单个条目。
 * @param {Buffer} buffer
 * @param {any} entry
 */
function readZipEntry(buffer, entry) {
  ensureBounds(buffer, entry.localOffset, 30, "本地文件头");
  if (buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) {
    throw new Error("报告登记被拒绝：DOCX 本地文件头签名损坏。");
  }
  const localNameLength = buffer.readUInt16LE(entry.localOffset + 26);
  const localExtraLength = buffer.readUInt16LE(entry.localOffset + 28);
  const localFlags = buffer.readUInt16LE(entry.localOffset + 6);
  const localMethod = buffer.readUInt16LE(entry.localOffset + 8);
  if (localFlags !== entry.flags || localMethod !== entry.method) {
    throw new Error("报告登记被拒绝：DOCX 本地文件头与中央目录不一致。");
  }
  const dataOffset = entry.localOffset + 30 + localNameLength + localExtraLength;
  ensureBounds(buffer, entry.localOffset + 30, localNameLength, "本地文件名");
  const localName = decodeUtf8(
    buffer.subarray(entry.localOffset + 30, entry.localOffset + 30 + localNameLength),
    "本地文件名",
  );
  if (localName !== entry.name) {
    throw new Error("报告登记被拒绝：DOCX 本地文件名与中央目录不一致。");
  }
  ensureBounds(buffer, dataOffset, entry.compressedSize, "条目数据");
  const compressed = buffer.subarray(dataOffset, dataOffset + entry.compressedSize);
  let data;
  if (entry.method === 0) {
    data = Buffer.from(compressed);
  } else {
    try {
      data = inflateRawSync(compressed, {
        maxOutputLength: Math.min(entry.uncompressedSize + 1, REPORT_LIMITS.maxEntryBytes + 1),
      });
    } catch {
      throw new Error("报告登记被拒绝：DOCX 条目解压失败或超过上限。");
    }
  }
  if (data.length !== entry.uncompressedSize) {
    throw new Error("报告登记被拒绝：DOCX 条目解压后大小与声明不一致。");
  }
  return data;
}

function rejectMacrosAndEmbeddings(entries) {
  for (const entry of entries.values()) {
    const name = entry.lower;
    if (name.includes("vbaproject") || name === "word/vbadata.xml"
      || name.startsWith("word/activex/") || name.startsWith("word/embeddings/")
      || name.includes("oleobject") || name.startsWith("customui/")) {
      throw new Error("报告登记被拒绝：DOCX 含宏、ActiveX、OLE 或嵌入对象，拒绝解析。");
    }
  }
}

function rejectExternalRelationships(buffer, entries) {
  for (const entry of entries.values()) {
    if (!entry.lower.endsWith(".rels")) continue;
    const xml = decodeUtf8(readZipEntry(buffer, entry), "DOCX 关系文件");
    if (/TargetMode\s*=\s*(["'])External\1/iu.test(xml)
      || /Target\s*=\s*(["'])(?:https?:|file:|mailto:|\\\\|\/\/)/iu.test(xml)) {
      throw new Error("报告登记被拒绝：DOCX 含外部关系/外链，拒绝解析。");
    }
  }
}

function assertNoMacroContentType(buffer, entries) {
  const entry = entries.get("[content_types].xml");
  if (!entry) throw new Error("报告登记被拒绝：DOCX 缺少 [Content_Types].xml。");
  const xml = decodeUtf8(readZipEntry(buffer, entry), "内容类型");
  if (/macroEnabled|vbaProject|activeX/iu.test(xml)) {
    throw new Error("报告登记被拒绝：DOCX 声明了宏或 ActiveX 内容，拒绝解析。");
  }
}

function* xmlTokens(xml) {
  let index = 0;
  while (index < xml.length) {
    if (xml[index] === "<") {
      let cursor = index + 1;
      let quote = "";
      while (cursor < xml.length) {
        const char = xml[cursor];
        if (quote) {
          if (char === quote) quote = "";
        } else if (char === '"' || char === "'") {
          quote = char;
        } else if (char === ">") {
          break;
        }
        cursor += 1;
      }
      if (cursor >= xml.length) {
        throw new Error("报告登记被拒绝：DOCX 正文 XML 标签未闭合。");
      }
      yield xml.slice(index, cursor + 1);
      index = cursor + 1;
    } else {
      const next = xml.indexOf("<", index);
      const end = next < 0 ? xml.length : next;
      yield xml.slice(index, end);
      index = end;
    }
  }
}

function xmlLocalName(tagBody) {
  const match = /^\s*\/?\s*(?:[A-Za-z_][\w.-]*:)?([A-Za-z_][\w.-]*)/u.exec(tagBody);
  return match ? match[1].toLowerCase() : "";
}

function decodeXmlText(raw) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return raw.replace(/&(#x[0-9a-f]+|#\d+|[A-Za-z][A-Za-z0-9]+);/giu, (_full, body) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const codePoint = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff
        || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
        throw new Error("报告登记被拒绝：DOCX 正文含非法 XML 字符引用。");
      }
      return String.fromCodePoint(codePoint);
    }
    const lower = body.toLowerCase();
    if (Object.hasOwn(named, lower)) return named[lower];
    throw new Error("报告登记被拒绝：DOCX 正文含不支持的 XML 实体。");
  });
}

function escapeTableCell(value) {
  return value.replace(/\\/gu, "\\\\").replace(/\|/gu, "\\|")
    .replace(/\r?\n/gu, "<br>").trim();
}

function renderBlocks(blocks) {
  const pieces = [];
  for (const block of blocks) {
    if (block.type === "paragraph") {
      const text = block.text.trim();
      if (text) pieces.push(text);
      continue;
    }
    const rows = block.rows
      .map((row) => row.map((cell) => escapeTableCell(cell)))
      .filter((row) => row.length > 0);
    if (rows.length === 0) continue;
    const width = Math.max(...rows.map((row) => row.length));
    const padded = rows.map((row) => [
      ...row,
      ...Array.from({ length: width - row.length }, () => ""),
    ]);
    const lines = [
      `| ${padded[0].join(" | ")} |`,
      `| ${Array.from({ length: width }, () => "---").join(" | ")} |`,
      ...padded.slice(1).map((row) => `| ${row.join(" | ")} |`),
    ];
    pieces.push(lines.join("\n"));
  }
  return pieces.join("\n\n").trim();
}

/**
 * 从 word/document.xml 抽取正文段落和表格；忽略页眉页脚、批注、脚注。
 * @param {string} xml
 */
export function extractDocxBody(xml) {
  if (typeof xml !== "string" || xml.length === 0) {
    throw new Error("报告登记被拒绝：DOCX 正文为空。");
  }
  xml = xml.replace(/<!--[\s\S]*?-->/gu, "").replace(/<\?[\s\S]*?\?>/gu, "");
  if (/<!DOCTYPE|<!ENTITY/iu.test(xml)) {
    throw new Error("报告登记被拒绝：DOCX 正文含 DOCTYPE/ENTITY，拒绝解析。");
  }
  if (/<\s*(?:[A-Za-z_][\w.-]*:)?(?:altChunk|object|pict|drawing|instrText|fldChar|subDoc|externalData)\b/iu.test(xml)) {
    throw new Error("报告登记被拒绝：DOCX 正文含对象、绘图、域代码或外部内容块，拒绝解析。");
  }
  const blocks = [];
  let paragraph = "";
  let paragraphOpen = false;
  let inText = false;
  let table = null;
  let row = null;
  let cell = null;
  let sawBody = false;

  const closeParagraph = () => {
    if (!paragraphOpen) return;
    paragraphOpen = false;
    if (cell !== null) {
      const text = paragraph.trim();
      if (text) cell += `${cell ? "\n" : ""}${text}`;
    } else {
      blocks.push({ type: "paragraph", text: paragraph });
    }
    paragraph = "";
  };

  for (const token of xmlTokens(xml)) {
    if (!token.startsWith("<")) {
      if (inText) paragraph += decodeXmlText(token);
      continue;
    }
    if (token.startsWith("<!--") || token.startsWith("<?")) continue;
    if (token.startsWith("<!")) {
      throw new Error("报告登记被拒绝：DOCX 正文含不支持的 XML 声明。");
    }
    const closing = token.startsWith("</");
    const selfClosing = /\/\s*>$/u.test(token);
    const body = token.slice(closing ? 2 : 1, token.length - (selfClosing ? 2 : 1));
    const name = xmlLocalName(body);
    if (closing) {
      switch (name) {
        case "t":
          if (!inText) throw new Error("报告登记被拒绝：DOCX 正文文本标签未闭合。");
          inText = false;
          break;
        case "p":
          closeParagraph();
          break;
        case "tc":
          if (cell === null || row === null) {
            throw new Error("报告登记被拒绝：DOCX 表格单元格结构损坏。");
          }
          row.push(cell);
          cell = null;
          break;
        case "tr":
          if (row === null || table === null) {
            throw new Error("报告登记被拒绝：DOCX 表格行结构损坏。");
          }
          if (row.length > 0) table.rows.push(row);
          row = null;
          break;
        case "tbl":
          if (table === null) throw new Error("报告登记被拒绝：DOCX 表格结构损坏。");
          if (table.rows.length > 0) blocks.push({ type: "table", rows: table.rows });
          table = null;
          break;
        default:
          break;
      }
      continue;
    }

    switch (name) {
      case "body":
        sawBody = true;
        break;
      case "t":
        if (inText) throw new Error("报告登记被拒绝：DOCX 正文文本标签嵌套。");
        inText = true;
        break;
      case "tab":
        if (paragraphOpen) paragraph += "\t";
        break;
      case "br":
      case "cr":
        if (paragraphOpen) paragraph += "\n";
        break;
      case "p":
        if (paragraphOpen) throw new Error("报告登记被拒绝：DOCX 正文段落嵌套。");
        paragraphOpen = true;
        paragraph = "";
        break;
      case "tbl":
        if (table !== null) throw new Error("报告登记被拒绝：DOCX 嵌套表格不受支持。");
        table = { rows: [] };
        break;
      case "tr":
        if (table === null || row !== null) {
          throw new Error("报告登记被拒绝：DOCX 表格行结构损坏。");
        }
        row = [];
        break;
      case "tc":
        if (row === null || cell !== null) {
          throw new Error("报告登记被拒绝：DOCX 表格单元格结构损坏。");
        }
        cell = "";
        break;
      default:
        break;
    }
  }

  if (inText || paragraphOpen || table !== null || row !== null || cell !== null) {
    throw new Error("报告登记被拒绝：DOCX 正文结构未闭合。");
  }
  if (!sawBody) throw new Error("报告登记被拒绝：DOCX 缺少正文 body。");
  return renderBlocks(blocks);
}

/**
 * 解析内联 base64 DOCX，返回规范化正文和表格 Markdown。
 * @param {unknown} base64
 */
export function parseDocxBase64(base64) {
  if (typeof base64 !== "string" || base64.length === 0) {
    throw new Error("报告登记被拒绝：format=docx 时必须提供 docxBase64。");
  }
  const cleaned = base64.replace(/\s+/gu, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(cleaned) || cleaned.length % 4 !== 0) {
    throw new Error("报告登记被拒绝：docxBase64 不是合法的 base64。");
  }
  if (cleaned.length > Math.ceil((REPORT_LIMITS.maxDocxBytes * 4) / 3) + 4) {
    throw new Error(`报告登记被拒绝：DOCX 超过 ${REPORT_LIMITS.maxDocxBytes} 字节上限。`);
  }
  const bytes = Buffer.from(cleaned, "base64");
  if (bytes.length === 0 || bytes.length > REPORT_LIMITS.maxDocxBytes) {
    throw new Error(`报告登记被拒绝：DOCX 超过 ${REPORT_LIMITS.maxDocxBytes} 字节上限。`);
  }
  const expected = Math.floor((cleaned.length * 3) / 4)
    - (cleaned.endsWith("==") ? 2 : cleaned.endsWith("=") ? 1 : 0);
  if (bytes.length !== expected || bytes.length < 4 || bytes.readUInt32LE(0) !== 0x04034b50) {
    throw new Error("报告登记被拒绝：docxBase64 不是完整的 DOCX/ZIP 字节。");
  }

  const { entries } = readZipDirectory(bytes);
  rejectMacrosAndEmbeddings(entries);
  assertNoMacroContentType(bytes, entries);
  rejectExternalRelationships(bytes, entries);

  const documentEntry = entries.get("word/document.xml");
  if (!documentEntry) throw new Error("报告登记被拒绝：DOCX 缺少 word/document.xml。");
  const xml = decodeUtf8(readZipEntry(bytes, documentEntry), "DOCX 正文");
  const text = extractDocxBody(xml);
  if (!text) throw new Error("报告登记被拒绝：DOCX 正文为空。");
  if (text.length > REPORT_LIMITS.maxReportChars) {
    throw new Error(`报告登记被拒绝：DOCX 正文超过 ${REPORT_LIMITS.maxReportChars} 字符上限。`);
  }
  return text;
}

function publicMeta(entry) {
  return Object.freeze({
    handle: entry.handle,
    format: entry.format,
    title: entry.title,
    chars: entry.text.length,
    bytes: entry.bytes,
    pages: entry.pages,
    expiresAt: new Date(entry.expiresAt).toISOString(),
  });
}

/**
 * 进程内报告存储：登记即冻结，按 TTL 和父会话隔离。
 * @param {{ttlMs?: number, maxPerSession?: number, pageChars?: number, now?: () => number}} options
 */
export function createReportStore(options = {}) {
  const ttlMs = clampInt(options.ttlMs, 60_000, 120 * 60_000, REPORT_LIMITS.defaultTtlMs);
  const maxPerSession = clampInt(
    options.maxPerSession,
    1,
    200,
    REPORT_LIMITS.defaultMaxPerSession,
  );
  const pageChars = clampInt(
    options.pageChars,
    1,
    REPORT_LIMITS.maxPageChars,
    REPORT_LIMITS.defaultPageChars,
  );
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const reports = new Map();

  const purgeExpired = () => {
    const current = now();
    for (const [handle, entry] of reports) {
      if (entry.expiresAt <= current) reports.delete(handle);
    }
  };

  const add = (record) => {
    purgeExpired();
    const parentSessionId = asText(record?.parentSessionId);
    const childSessionId = asText(record?.childSessionId);
    const text = asText(record?.text);
    const format = record?.format === "docx" ? "docx" : "md";
    if (!parentSessionId || !childSessionId) {
      throw new Error("报告登记被拒绝：缺少父/子会话绑定。");
    }
    if (!text) throw new Error("报告登记被拒绝：报告正文为空。");
    let count = 0;
    for (const entry of reports.values()) {
      if (entry.parentSessionId === parentSessionId) count += 1;
    }
    if (count >= maxPerSession) {
      throw new Error(`报告登记被拒绝：本主管会话的未过期报告已达 ${maxPerSession} 份上限，请先读取或等待 TTL。`);
    }
    const createdAt = now();
    let handle = "";
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = `rep_${randomBytes(18).toString("base64url")}`;
      if (!reports.has(candidate)) {
        handle = candidate;
        break;
      }
    }
    if (!handle) throw new Error("报告登记被拒绝：无法分配唯一 handle。");
    const entry = Object.freeze({
      handle,
      parentSessionId,
      childSessionId,
      title: normalizeTitle(record?.title),
      format,
      text,
      bytes: Buffer.byteLength(text, "utf8"),
      pageChars,
      pages: Math.max(1, Math.ceil(text.length / pageChars)),
      sha256: createHash("sha256").update(text, "utf8").digest("hex"),
      createdAt,
      expiresAt: createdAt + ttlMs,
    });
    reports.set(handle, entry);
    return publicMeta(entry);
  };

  const readPage = (handle, page, parentSessionId) => {
    purgeExpired();
    if (typeof handle !== "string" || !HANDLE_RE.test(handle)) {
      throw new Error("读取报告被拒绝：handle 格式不正确。");
    }
    const entry = reports.get(handle);
    if (!entry) throw new Error("读取报告被拒绝：未知或已过期的报告 handle。");
    if (entry.parentSessionId !== parentSessionId) {
      throw new Error("读取报告被拒绝：报告不属于当前主管会话。");
    }
    const requested = page === undefined ? 1 : page;
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > entry.pages) {
      throw new Error(`读取报告被拒绝：page 必须在 1..${entry.pages} 之间。`);
    }
    const start = (requested - 1) * entry.pageChars;
    return Object.freeze({
      handle: entry.handle,
      title: entry.title,
      format: entry.format,
      page: requested,
      totalPages: entry.pages,
      nextPage: requested < entry.pages ? requested + 1 : -1,
      done: requested >= entry.pages,
      totalChars: entry.text.length,
      text: entry.text.slice(start, start + entry.pageChars),
    });
  };

  return Object.freeze({
    add,
    readPage,
    purgeExpired,
    get size() {
      return reports.size;
    },
  });
}

function assertPlainArgs(args, allowed) {
  if (!isRecord(args)) throw new Error("报告工具参数必须是对象。");
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new Error(`报告工具不接受参数「${key}」；不允许路径、目录或未知字段。`);
  }
}

function renderRegisterResult(_args, value) {
  return [{
    type: "text",
    text: `已登记执行报告 ${value.handle}（${value.chars} 字，${value.pages} 页，${value.expiresAt} 过期）。把 handle 原样交回主管；主管用 ${REPORT_READ_TOOL}(handle, page) 分页读取。`,
  }];
}

function renderReadResult(_args, value) {
  const footer = value.done
    ? "\n\n[报告结束]"
    : `\n\n[还有下一页：${REPORT_READ_TOOL}({ handle: "${value.handle}", page: ${value.nextPage} })]`;
  return [{
    type: "text",
    text: `【执行报告】${value.title}\n第 ${value.page}/${value.totalPages} 页（共 ${value.totalChars} 字）\n\n${value.text}${footer}`,
  }];
}

/**
 * 构造两个工具定义。调用方负责只在显式启用时注册。
 * @param {{ctx: any, store: ReturnType<typeof createReportStore>, getPair?: () => ReturnType<import("./supervisor-policy.mjs").resolvePairConfig>, pair?: ReturnType<import("./supervisor-policy.mjs").resolvePairConfig>}} deps
 */
export function createReportTools({ ctx, store, getPair, pair = DEFAULT_PAIR }) {
  // 执行路由是 volatile 配置：每次执行都通过 getPair() 读取当前值，不捕获 apply 时的旧值。
  const readPair = typeof getPair === "function" ? getPair : () => pair;
  const register = {
    name: REPORT_REGISTER_TOOL,
    description: `Execution-side only. Register a finished execution report for this delegation's supervisor. Provide the full report body inline as markdown (format="md", text=...) or a DOCX as base64 bytes (format="docx", docxBase64=...). This tool reads no file path and accepts no directory; it rejects macros, external links, oversized archives and unknown callers. It returns an opaque handle that the supervisor reads with read_report. Only a live direct child of a top-level supervisor session that is running the currently configured executor route may register.`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        format: {
          type: "string",
          enum: ["md", "docx"],
          description: "Report format: md (inline text) or docx (inline base64 DOCX bytes).",
        },
        text: {
          type: "string",
          description: "Full markdown body when format=md. No file path.",
        },
        docxBase64: {
          type: "string",
          description: "Base64 of the complete .docx bytes when format=docx. No file path.",
        },
        title: {
          type: "string",
          description: "Optional short title; defaults to 执行报告.",
        },
      },
      required: ["format"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          handle: { type: "string" },
          format: { type: "string" },
          title: { type: "string" },
          chars: { type: "integer" },
          bytes: { type: "integer" },
          pages: { type: "integer" },
          expiresAt: { type: "string" },
        },
        required: ["handle", "format", "title", "chars", "bytes", "pages", "expiresAt"],
      },
      render: renderRegisterResult,
    },
    async execute(args, exec) {
      assertPlainArgs(args, new Set(["format", "text", "docxBase64", "title"]));
      const child = exec?.agent;
      const currentPair = readPair() ?? DEFAULT_PAIR;
      const { childId, parentSessionId } = verifyChildIdentity(ctx, child, currentPair);
      if (args.format !== "md" && args.format !== "docx") {
        throw new Error("报告登记被拒绝：format 只能是 md 或 docx。");
      }
      let text;
      if (args.format === "md") {
        if (args.docxBase64 !== undefined) {
          throw new Error("报告登记被拒绝：format=md 时不能同时提供 docxBase64。");
        }
        text = normalizeMarkdown(args.text);
      } else {
        if (args.text !== undefined) {
          throw new Error("报告登记被拒绝：format=docx 时不能同时提供 text。");
        }
        text = parseDocxBase64(args.docxBase64);
      }
      return store.add({
        parentSessionId,
        childSessionId: childId,
        title: args.title,
        format: args.format,
        text,
      });
    },
  };

  const read = {
    name: REPORT_READ_TOOL,
    description: `Supervisor-only. Read one execution report by opaque handle, one page at a time. It accepts only { handle, page } — never a path, glob, directory listing or command. Handles are bound to this exact supervisor session and expire; reports are frozen at registration. Use the handle returned by the delegated executor child (usually in the workflow result), then read pages until done.`,
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        handle: {
          type: "string",
          description: "Opaque report handle returned by report_register (starts with rep_).",
        },
        page: {
          type: "integer",
          description: "1-based page number; defaults to 1. Page size is fixed per report.",
        },
      },
      required: ["handle"],
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          handle: { type: "string" },
          title: { type: "string" },
          format: { type: "string" },
          page: { type: "integer" },
          totalPages: { type: "integer" },
          nextPage: { type: "integer" },
          done: { type: "boolean" },
          totalChars: { type: "integer" },
          text: { type: "string" },
        },
        required: [
          "handle", "title", "format", "page", "totalPages",
          "nextPage", "done", "totalChars", "text",
        ],
      },
      render: renderReadResult,
    },
    async execute(args, exec) {
      assertPlainArgs(args, new Set(["handle", "page"]));
      const { parentSessionId } = verifySupervisorIdentity(exec?.agent);
      return store.readPage(args.handle, args.page, parentSessionId);
    },
  };

  return { register, read };
}
