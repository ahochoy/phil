import { useState, type ReactNode } from "react";
import { BudgetBanner } from "../components/BudgetBanner";
import { DotGrid } from "../ui/DotGrid";
import styles from "./AppShell.module.css";
import type { Crumb } from "./Breadcrumbs";
import { Header } from "./Header";
import { SetCrumbsContext } from "./headerCrumbs";
import { ProjectSearch } from "./ProjectSearch";
import { SpendPill } from "./SpendPill";

/** The dot grid, the header, the budget banner and the page. Every route renders inside it. */
export function AppShell({ children }: { children: ReactNode }) {
  // Pages set the breadcrumbs through useHeaderCrumbs; without any the header shows the main nav.
  const [crumbs, setCrumbs] = useState<Crumb[] | undefined>(undefined);
  return (
    <div className={styles.shell}>
      <DotGrid />
      <Header
        crumbs={crumbs}
        headerRight={
          <>
            <SpendPill />
            <ProjectSearch />
          </>
        }
      />
      <BudgetBanner />
      <SetCrumbsContext.Provider value={setCrumbs}>
        <main className={styles.main}>{children}</main>
      </SetCrumbsContext.Provider>
    </div>
  );
}
