import type { ReactNode } from "react";
import { BudgetBanner } from "../components/BudgetBanner";
import { DotGrid } from "../ui/DotGrid";
import styles from "./AppShell.module.css";
import { Header } from "./Header";

/** The dot grid, the header, the budget banner and the page. Every route renders inside it. */
export function AppShell({ children }: { children: ReactNode }) {
  return (
    <div className={styles.shell}>
      <DotGrid />
      <Header />
      <BudgetBanner />
      <main className={styles.main}>{children}</main>
    </div>
  );
}
