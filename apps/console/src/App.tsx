import { Link, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";
import { AppLayout } from "./components/Layout";
import { PageLoading, useTitle } from "./components/ui";
import { Account } from "./pages/Account";
import { Activity } from "./pages/Activity";
import { ForgotPassword, Login, ResetPassword, Signup, VerifyEmail } from "./pages/Auth";
import { CollectionDetail } from "./pages/CollectionDetail";
import { Collections } from "./pages/Collections";
import { Keys } from "./pages/Keys";
import { Overview } from "./pages/Overview";
import { ProjectSettings } from "./pages/ProjectSettings";
import { Projects } from "./pages/Projects";
import { Usage } from "./pages/Usage";
import { ProjectProvider } from "./project";
import { useSession } from "./session";

function RequireAuth() {
  const { me, loading } = useSession();
  const loc = useLocation();
  if (loading) return <PageLoading />;
  if (!me) {
    const next = loc.pathname + loc.search;
    return <Navigate to={next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`} replace />;
  }
  return <Outlet />;
}

function ProjectRoutes() {
  return (
    <ProjectProvider>
      <Outlet />
    </ProjectProvider>
  );
}

function NotFound() {
  useTitle("Not found");
  return (
    <div className="center-page">
      <div className="empty">
        <h1 style={{ fontSize: 48 }}>404</h1>
        <p>This page doesn't exist or you don't have access to it.</p>
        <Link to="/" className="btn primary">Back to projects</Link>
      </div>
    </div>
  );
}

export function App() {
  const { loading } = useSession();
  if (loading) return <PageLoading />;
  return (
    <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/signup" element={<Signup />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/verify-email" element={<VerifyEmail />} />
      <Route element={<RequireAuth />}>
        <Route element={<AppLayout />}>
          <Route index element={<Projects />} />
          <Route path="account" element={<Account />} />
          <Route path="p/:pid" element={<ProjectRoutes />}>
            <Route index element={<Overview />} />
            <Route path="collections" element={<Collections />} />
            <Route path="collections/:name" element={<CollectionDetail />} />
            <Route path="keys" element={<Keys />} />
            <Route path="usage" element={<Usage />} />
            <Route path="activity" element={<Activity />} />
            <Route path="settings" element={<ProjectSettings />} />
          </Route>
          <Route path="*" element={<NotFound />} />
        </Route>
      </Route>
    </Routes>
  );
}
