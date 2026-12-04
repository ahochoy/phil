import { Anchor, AppShell, Container, Group, Title } from "@mantine/core";
import { Link, Route, Routes } from "react-router";
import { BudgetBanner } from "./components/BudgetBanner";
import { BudgetSettings } from "./pages/BudgetSettings";
import { ItemDetail } from "./pages/ItemDetail";
import { NotificationSettings } from "./pages/NotificationSettings";
import { ProjectForm } from "./pages/ProjectForm";
import { ProjectPage } from "./pages/ProjectPage";
import { Projects } from "./pages/Projects";

export function App() {
  return (
    <AppShell header={{ height: 56 }} padding="md">
      <AppShell.Header px="md" style={{ display: "flex", alignItems: "center" }}>
        <Group gap="lg">
          <Title order={3}>
            <Link to="/" style={{ color: "inherit", textDecoration: "none" }}>
              Phil factory
            </Link>
          </Title>
          <Anchor component={Link} to="/settings/budget" size="sm">
            Settings
          </Anchor>
        </Group>
      </AppShell.Header>
      <AppShell.Main>
        <BudgetBanner />
        <Container size="lg">
          <Routes>
            <Route path="/" element={<Projects />} />
            <Route path="/projects/new" element={<ProjectForm />} />
            <Route path="/projects/:id" element={<ProjectPage />} />
            <Route path="/projects/:id/edit" element={<ProjectForm />} />
            <Route path="/items/:id" element={<ItemDetail />} />
            <Route path="/settings/budget" element={<BudgetSettings />} />
            <Route path="/settings/notifications" element={<NotificationSettings />} />
            <Route path="*" element={<Projects />} />
          </Routes>
        </Container>
      </AppShell.Main>
    </AppShell>
  );
}
