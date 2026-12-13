// 主题：跟随系统 / 亮 / 暗。偏好是 UI 设置，不是凭证；可存 localStorage。
// 令牌本身在 frontend/design/tokens.css，这里只切换 data-theme 并记录选择。
import { useCallback, useLayoutEffect, useState } from "react";

export type ThemeChoice = "system" | "light" | "dark";
const STORAGE_KEY = "mc001.theme";
const CHOICES: ThemeChoice[] = ["system", "light", "dark"];

function readChoice(): ThemeChoice {
  // 便于联调/截图验证：?theme=dark|light 显式覆盖（不写回偏好）。
  try {
    const override = new URLSearchParams(window.location.search).get("theme");
    if (override === "light" || override === "dark" || override === "system") return override;
  } catch {
    /* 非浏览器环境忽略 */
  }
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === "light" || raw === "dark" || raw === "system" ? raw : "system";
  } catch {
    return "system";
  }
}

export function useTheme(): {
  choice: ThemeChoice;
  setChoice: (choice: ThemeChoice) => void;
  cycle: () => void;
} {
  const [choice, setChoiceState] = useState<ThemeChoice>(readChoice);

  useLayoutEffect(() => {
    // CSS owns the resolved appearance. An OS change needs no React tree update.
    const media = choice === "system" ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined;
    const apply = () => {
      const nextResolved = choice === "system" ? (media?.matches ? "dark" : "light") : choice;
      document.documentElement.dataset.theme = nextResolved;
      document.documentElement.style.colorScheme = nextResolved;
    };
    apply();
    try {
      localStorage.setItem(STORAGE_KEY, choice);
    } catch {
      /* 主题偏好存不了不影响使用 */
    }
    if (!media) return;
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [choice]);

  const setChoice = useCallback((next: ThemeChoice) => setChoiceState(next), []);
  const cycle = useCallback(() => {
    setChoiceState((current) => {
      const index = CHOICES.indexOf(current);
      return CHOICES[(index + 1) % CHOICES.length] ?? "system";
    });
  }, []);

  return { choice, setChoice, cycle };
}
