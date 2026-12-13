import { lazy, Suspense, useEffect, useState, useSyncExternalStore } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster, toast } from "sonner";
import { ApiError, getToken, onAuthChange } from "./lib/api";
import { LiveProvider } from "./lib/live";
import { TooltipProvider } from "./components/ui/tooltip";
import { AppShell } from "./components/layout/AppShell";
import { LoginScreen } from "./pages/Login";
import { PageSkeleton } from "./components/layout/PageSkeleton";
import { ProjectsPage } from "./pages/Projects";

const ProjectPage = lazy(() => import("./pages/project/ProjectPage"));
const WorkersPage = lazy(() => import("./pages/Workers"));
const ProvidersPage = lazy(() => import("./pages/Providers"));
const AgentsPage = lazy(() => import("./pages/Agents"));
const SystemPage = lazy(() => import("./pages/System"));
const McpPage = lazy(() => import("./pages/Mcp"));

function makeClient(): QueryClient {
  let lastToast = 0;
  return new QueryClient({
    queryCache: new QueryCache({
      onError: (e) => {
        if (e instanceof ApiError && (e.status === 401 || e.status === 404)) return;
        // Avoid toast storms when the backend goes away; the connection indicator shows the state.
        if (Date.now() - lastToast < 5000) return;
        lastToast = Date.now();
        toast.error(`Request failed: ${e.message}`);
      },
    }),
    defaultOptions: {
      queries: {
        staleTime: 5_000,
        refetchOnWindowFocus: true,
        retry: (n, e) => !(e instanceof ApiError && [401, 403, 404].includes(e.status)) && n < 2,
      },
    },
  });
}

function useToken(): string | null {
  return useSyncExternalStore(onAuthChange, getToken);
}

export function App() {
  const token = useToken();
  const [client] = useState(makeClient);
  useEffect(() => {
    if (!token) client.clear();
  }, [token, client]);

  return (
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={250}>
        {token ? (
          <LiveProvider enabled={Boolean(token)}>
            <BrowserRouter>
              <AppShell>
                <Suspense fallback={<PageSkeleton />}>
                  <Routes>
                    <Route path="/" element={<ProjectsPage />} />
                    <Route path="/projects/:id/:tab?" element={<ProjectPage />} />
                    <Route path="/workers" element={<WorkersPage />} />
                    <Route path="/providers" element={<ProvidersPage />} />
                    <Route path="/agents" element={<AgentsPage />} />
                    <Route path="/mcp" element={<McpPage />} />
                    <Route path="/system" element={<SystemPage />} />
                    <Route path="*" element={<Navigate to="/" replace />} />
                  </Routes>
                </Suspense>
              </AppShell>
            </BrowserRouter>
          </LiveProvider>
        ) : (
          <LoginScreen />
        )}
        <Toaster theme="dark" position="bottom-right" richColors closeButton toastOptions={{ style: { fontSize: 13 } }} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
