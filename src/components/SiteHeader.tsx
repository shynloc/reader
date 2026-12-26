import Link from "next/link";

type Props = {
  active?: "today" | "history" | "about" | "admin" | "status";
};

export function SiteHeader({ active = "today" }: Props) {
  return (
    <header className="masthead">
      <div className="brand">朝夕读报</div>
      <div className="brand-sub">READER · JINTAO.CO.UK · DAILY CLIPPING BOARD</div>
      <nav className="nav-row" aria-label="主导航">
        <Link className={`nav-tab ${active === "today" ? "active" : ""}`} href="/daily">
          今日
        </Link>
        <Link className={`nav-tab ${active === "history" ? "active" : ""}`} href="/history">
          历史
        </Link>
        <Link className={`nav-tab ${active === "status" ? "active" : ""}`} href="/status">
          状态
        </Link>
        <Link className={`nav-tab ${active === "about" ? "active" : ""}`} href="/about">
          关于
        </Link>
        <Link className={`nav-tab ${active === "admin" ? "active" : ""}`} href="/admin">
          管理
        </Link>
        <a className="nav-tab" href="/rss.xml" rel="alternate">
          RSS
        </a>
        <a className="nav-tab" href="https://jintao.co.uk" rel="noreferrer">
          主站
        </a>
      </nav>
    </header>
  );
}
