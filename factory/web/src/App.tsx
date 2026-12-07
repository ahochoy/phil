import { Navigate, Route, Routes, useParams } from "react-router";
import { BudgetSettings } from "./pages/BudgetSettings";
import { ItemDetail } from "./pages/ItemDetail";
import { ItemRedirect } from "./pages/ItemRedirect";
import { NotFound } from "./pages/NotFound";
import { NotificationSettings } from "./pages/NotificationSettings";
import { ProjectForm } from "./pages/ProjectForm";
import { ProjectBoardPage } from "./pages/ProjectBoardPage";
import { ProjectLayout } from "./pages/ProjectLayout";
import { Projects } from "./pages/Projects";
import { AppShell } from "./shell/AppShell";

function EditRedirect() {
  const { id = "" } = useParams();
  return <Navigate to={`/projects/${id}/settings`} replace />;
}

// Where a screen isn't rebuilt yet, its route renders the page that covers it today.
export function App() {
  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<Projects />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/new" element={<ProjectForm />} />
        <Route path="/projects/:id" element={<ProjectLayout />}>
          <Route index element={<ProjectBoardPage />} />
          {/* History and Docs and links aren't rebuilt yet; as before, they show the project's items. */}
          <Route path="history" element={<ProjectBoardPage />} />
          <Route path="links" element={<ProjectBoardPage />} />
        </Route>
        <Route path="/projects/:projectId/items/:id" element={<ItemDetail />} />
        <Route path="/projects/:id/settings" element={<ProjectForm />} />
        <Route path="/projects/:id/edit" element={<EditRedirect />} />
        <Route path="/history" element={<Projects />} />
        <Route path="/settings/budget" element={<BudgetSettings />} />
        <Route path="/settings/notifications" element={<NotificationSettings />} />
        <Route path="/items/:id" element={<ItemRedirect />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </AppShell>
  );
}
