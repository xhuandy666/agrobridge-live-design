export function meaningful(text: string) {
  // A split marker like "[听不" must not start the clock.
  return text.normalize("NFKC").replace(/[\[【［]\s*(?:听不清|未听清|无法辨认|此段未译|无法识别)\s*[\]】］]/gu, "")
    .replace(/[\[【［]\s*(?:听(?:不(?:清)?)?|未(?:听(?:清)?)?|无法(?:识(?:别)?|辨(?:认)?)?)?$/u, "")
    .replace(/[\p{P}\p{Z}\p{S}\s]/gu, "");
}

const han = /\p{Script=Han}/u;
export const hasChinese = (text: string) => han.test(meaningful(text));
