import { Navigate, Route, Routes, useParams } from "react-router";
import { HistoryPage } from "./history/HistoryPage";
import { Home } from "./home/Home";
import { BudgetSettings } from "./pages/BudgetSettings";
import { ItemRedirect } from "./pages/ItemRedirect";
import { ItemView } from "./pages/ItemView";
import { NotFound } from "./pages/NotFound";
import { NotificationSettings } from "./pages/NotificationSettings";
import { ProjectForm } from "./pages/ProjectForm";
import { ProjectBoardPage } from "./pages/ProjectBoardPage";
import { ProjectLayout } from "./pages/ProjectLayout";
import { ProjectsPage } from "./projects/ProjectsPage";
import { AppShell } from "./shell/AppShell";

function EditRedirect() {
  const { id = "" } = useParams();
  return <Navigate to={`/projects/${id}/settings`} replace />;
}

function ProjectHistory() {
  const { id = "" } = useParams();
  return <HistoryPage projectId={id} />;
}

// Where a screen isn't rebuilt yet, its route renders the page that covers it today.
export function App() {
  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<Home />} />
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/projects/new" element={<ProjectForm />} />
        <Route path="/projects/:id" element={<ProjectLayout />}>
          <Route index element={<ProjectBoardPage />} />
          <Route path="history" element={<ProjectHistory />} />
          {/* Docs and links isn't rebuilt yet; as before, it shows the project's items. */}
          <Route path="links" element={<ProjectBoardPage />} />
          {/* The board as stacked lanes, the project chat and the item's agent sidebar. */}
          <Route path="items/:itemId" element={<ItemView />} />
        </Route>
        <Route path="/projects/:id/settings" element={<ProjectForm />} />
        <Route path="/projects/:id/edit" element={<EditRedirect />} />
        <Route path="/history" element={<ProjectsPage />} />
        <Route path="/settings/budget" element={<BudgetSettings />} />
        <Route path="/settings/notifications" element={<NotificationSettings />} />
        <Route path="/items/:id" element={<ItemRedirect />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </AppShell>
  );
}
