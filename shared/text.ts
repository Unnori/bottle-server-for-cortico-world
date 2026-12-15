import {
  BODY_MAX,
  BODY_RAW_MAX,
  BODY_WEIGHT_MAX,
  NOTE_BODY_MAX,
  NOTE_RAW_MAX,
  NOTE_WEIGHT_MAX,
  TITLE_MAX,
  TITLE_RAW_MAX,
  TITLE_WEIGHT_MAX,
} from './contract.ts';

export type TextLimitMode = 'chars' | 'weighted';

/**
 * 按码点数字数。`'𠮷'.length` 是 2，但人类看到的是一个字。
 * 中文常见字都在 BMP 里，这个差别只在生僻字和 emoji 上，仍然按看到的算。
 */
export function countChars(text: string): number {
  return [...text].length;
}

const FULL_WEIGHT_EMOJI = /\p{Extended_Pictographic}/u;

function isFullWeightCodePoint(cp: number, ch: string): boolean {
  if (
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0x2e80 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7ff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x3ffff)
  ) {
    return true;
  }
  return FULL_WEIGHT_EMOJI.test(ch);
}

/**
 * 确定性加权字数（v1.1 协议）：
 * - CJK 表意文字、假名、谚文、全角标点与 Emoji 象形符记 1.0 单位；
 * - 其余半角/拉丁/西里尔/希腊/ASCII 字符记 0.4 单位；
 * - 向上取整并扣除 1e-9 浮点误差（300 个 ASCII 字符精确为 120 单位）。
 */
export function weightedLength(text: string): number {
  let units = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    units += isFullWeightCodePoint(cp, ch) ? 1 : 0.4;
  }
  return units === 0 ? 0 : Math.ceil(units - 1e-9);
}

export interface TitleCheck {
  ok: boolean;
  title: string;
  chars: number;
  weight: number;
  mode: TextLimitMode;
}

/** 标题必须是非空单行文本；正文仍由 checkBody 独立检查。默认走保守码点上限，服务端或已协商客户端显式传 'weighted'。 */
export function checkTitle(raw: unknown, mode: TextLimitMode = 'chars'): TitleCheck {
  if (typeof raw !== 'string') return { ok: false, title: '', chars: 0, weight: 0, mode };
  const title = raw.trim();
  const chars = countChars(title);
  const weight = weightedLength(title);
  const withinLimit = mode === 'weighted'
    ? weight <= TITLE_WEIGHT_MAX && chars <= TITLE_RAW_MAX
    : chars <= TITLE_MAX;
  return {
    ok: title.length > 0 && withinLimit && !/[\r\n\u2028\u2029]/u.test(title),
    title,
    chars,
    weight,
    mode,
  };
}

export interface BodyCheck {
  ok: boolean;
  /** 去掉首尾空白后的正文；ok 为 false 时是原样裁剪，便于回执里报字数。 */
  body: string;
  /** 原始码点数。 */
  chars: number;
  /** 加权单位数。 */
  weight: number;
  mode: TextLimitMode;
  reason?: 'empty' | 'too_long' | 'not_string';
}

/** 长度与空白的唯一判定。默认按老协议码点判定；v1.1 服务端及协商后的客户端传 'weighted'。 */
export function checkBody(raw: unknown, mode: TextLimitMode = 'chars'): BodyCheck {
  if (typeof raw !== 'string') return { ok: false, body: '', chars: 0, weight: 0, mode, reason: 'not_string' };
  const body = raw.trim();
  const chars = countChars(body);
  const weight = weightedLength(body);
  if (chars === 0) return { ok: false, body, chars, weight, mode, reason: 'empty' };
  const tooLong = mode === 'weighted'
    ? weight > BODY_WEIGHT_MAX || chars > BODY_RAW_MAX
    : chars > BODY_MAX;
  if (tooLong) return { ok: false, body, chars, weight, mode, reason: 'too_long' };
  return { ok: true, body, chars, weight, mode };
}

/** 小纸条使用同样的空白与模式规则：老协议 40 码点，v1.1 加权 40 单位（硬顶 120 码点）。 */
export function checkNote(raw: unknown, mode: TextLimitMode = 'chars'): BodyCheck {
  const result = checkBody(raw, mode);
  if (!result.ok) return result;
  const tooLong = mode === 'weighted'
    ? result.weight > NOTE_WEIGHT_MAX || result.chars > NOTE_RAW_MAX
    : result.chars > NOTE_BODY_MAX;
  return tooLong ? { ...result, ok: false, reason: 'too_long' } : result;
}

/**
 * 化名的形状：两个词（中文或英文，可含中间空格、连字符或间隔号）加 #四位数。
 * 同时禁止首尾空格/连字符与连续空格/连字符，防止把任意指令句伪装成化名。
 */
const PSEUDONYM = /^[\p{Script=Han}A-Za-z][\p{Script=Han}A-Za-z· -]{1,27}#\d{4}$/u;

/**
 * 海边邮局的固定署名（§13.2）。它**不是**人类化名，所以不能过 `safePseudonym` 那套
 * 「两个词 + #四位数」的形状检查——否则会被换成「一位陌生人」，种子信就伪装成了某个人。
 */
export const SEED_FROM = '海边邮局';

export function isPseudonym(value: string): boolean {
  if (!PSEUDONYM.test(value)) return false;
  const body = value.slice(0, -5);
  if (body.trim() !== body) return false;
  if (/[ -]$/.test(body)) return false;
  if (/ {2,}|--/.test(body)) return false;
  return true;
}

/**
 * 把不能念出来的名字换掉，回执与页面上都不显示原始值。
 *
 * 唯一的例外是海边邮局：那是我们自己写死的来源名，本来就要如实显示出来
 * （§13.1「来源固定标注为海边邮局，不伪装成任何一个人」）。
 */
export function safePseudonym(value: string | null | undefined, fallback = '一位陌生人'): string {
  if (typeof value !== 'string') return fallback;
  if (value === SEED_FROM) return SEED_FROM;
  return isPseudonym(value) ? value : fallback;
}

/** 这一封是不是海边邮局写的：它不回信，也不会裂开沉底。 */
export function isSeedSender(value: string | null | undefined): boolean {
  return value === SEED_FROM;
}
