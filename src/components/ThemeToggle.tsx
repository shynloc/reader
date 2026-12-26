"use client";

import { useEffect, useState } from "react";

const KEY = "reader_theme";

function applyTheme(dark: boolean) {
  document.documentElement.classList.toggle("dark-mode", dark);
  try {
    localStorage.setItem(KEY, dark ? "dark" : "light");
  } catch {
    /* ignore */
  }
}

export function ThemeToggle() {
  const [dark, setDark] = useState(false);
  const [pulled, setPulled] = useState(false);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(KEY);
      if (saved === "dark") {
        setDark(true);
        document.documentElement.classList.add("dark-mode");
      } else if (saved === "light") {
        setDark(false);
        document.documentElement.classList.remove("dark-mode");
      } else if (window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
        setDark(true);
        document.documentElement.classList.add("dark-mode");
      }
    } catch {
      /* ignore */
    }
  }, []);

  function toggle() {
    setPulled(true);
    setTimeout(() => setPulled(false), 180);
    const next = !document.documentElement.classList.contains("dark-mode");
    setDark(next);
    applyTheme(next);
  }

  return (
    <>
      <button
        type="button"
        className={`lamp-switch ${pulled ? "pulled" : ""}`}
        onClick={toggle}
        aria-label={dark ? "切换到浅色模式" : "切换到深色模式"}
        title={dark ? "开灯" : "关灯"}
      >
        <span className="chain-line" />
        <span className="chain-beads" aria-hidden>
          {Array.from({ length: 8 }).map((_, i) => (
            <span key={i} className="bead" />
          ))}
        </span>
        <span className="chain-puller" />
      </button>
      <button type="button" className="theme-fallback" onClick={toggle}>
        {dark ? "浅色" : "深色"}
      </button>
    </>
  );
}
