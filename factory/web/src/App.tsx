import { AppShell, Container, Title } from "@mantine/core";
import { Link, Route, Routes } from "react-router";
import { ItemDetail } from "./pages/ItemDetail";
import { ProjectForm } from "./pages/ProjectForm";
import { ProjectPage } from "./pages/ProjectPage";
import { Projects } from "./pages/Projects";

export function App() {
  return (
    <AppShell header={{ height: 56 }} padding="md">
      <AppShell.Header px="md" style={{ display: "flex", alignItems: "center" }}>
        <Title order={3}>
          <Link to="/" style={{ color: "inherit", textDecoration: "none" }}>
            Phil factory
          </Link>
        </Title>
      </AppShell.Header>
      <AppShell.Main>
        <Container size="lg">
          <Routes>
            <Route path="/" element={<Projects />} />
            <Route path="/projects/new" element={<ProjectForm />} />
            <Route path="/projects/:id" element={<ProjectPage />} />
            <Route path="/projects/:id/edit" element={<ProjectForm />} />
            <Route path="/items/:id" element={<ItemDetail />} />
            <Route path="*" element={<Projects />} />
          </Routes>
        </Container>
      </AppShell.Main>
    </AppShell>
  );
}
