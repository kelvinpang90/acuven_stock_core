// ULID：48 位毫秒时间戳＋80 位随机数，26 个 Crockford Base32 大写字符（docs/ADMIN_FRONTEND.md 第 4.2 节）。
// 同一毫秒（或时钟倒退）时沿用上一个时间、随机部分加 1，所以同一个生成器给出的值严格递增、不重复。

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_CHARS = 10;
const RANDOM_CHARS = 16;
const RANDOM_BYTES = 10;
const MAX_TIME = 2 ** 48 - 1;
const MAX_RANDOM = (1n << 80n) - 1n;

export const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export type Clock = () => number;
export type RandomSource = (bytes: Uint8Array<ArrayBuffer>) => void;

const systemRandom: RandomSource = (bytes) => {
  crypto.getRandomValues(bytes);
};

function encodeTime(time: number): string {
  let out = "";
  let rest = time;
  for (let i = 0; i < TIME_CHARS; i += 1) {
    out = ALPHABET.charAt(rest % 32) + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

function encodeRandom(value: bigint): string {
  let out = "";
  let rest = value;
  for (let i = 0; i < RANDOM_CHARS; i += 1) {
    out = ALPHABET.charAt(Number(rest & 31n)) + out;
    rest >>= 5n;
  }
  return out;
}

function drawRandom(source: RandomSource): bigint {
  const bytes = new Uint8Array(RANDOM_BYTES);
  source(bytes);
  return bytes.reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
}

/** 造一个 ULID 生成器；测试注入时钟与随机源。 */
export function ulidFactory(clock: Clock = Date.now, random: RandomSource = systemRandom): () => string {
  let lastTime = -1;
  let lastRandom = 0n;
  return () => {
    const now = clock();
    if (!Number.isInteger(now) || now < 0 || now > MAX_TIME) {
      throw new Error(`时钟给出的毫秒数不在 48 位之内：${String(now)}`);
    }
    if (now > lastTime) {
      lastTime = now;
      lastRandom = drawRandom(random);
    } else {
      if (lastRandom === MAX_RANDOM) {
        throw new Error("同一毫秒内的 ULID 随机部分已用尽");
      }
      lastRandom += 1n;
    }
    return encodeTime(lastTime) + encodeRandom(lastRandom);
  };
}

/** 页面共用的生成器：系统时钟加 `crypto.getRandomValues`。 */
export const ulid: () => string = ulidFactory();
