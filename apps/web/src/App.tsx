import { useQuery } from "@tanstack/react-query";
import { Route, Routes } from "react-router";
import { fetchMe } from "./api/endpoints";
import { Layout } from "./components/Layout";
import { ErrorMessage, Loading } from "./components/Status";
import { AppPage } from "./pages/AppPage";
import { BuildPage } from "./pages/BuildPage";
import { HomePage } from "./pages/HomePage";
import { NewAppPage } from "./pages/NewAppPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { SignInPage } from "./pages/SignInPage";
import { ME_QUERY_KEY } from "./queryClient";

/** Decides between the sign-in page and the panel from `GET /api/me`. */
export function App() {
  const me = useQuery({ queryKey: ME_QUERY_KEY, queryFn: fetchMe });

  if (me.isPending) {
    return <Loading />;
  }
  if (me.isError) {
    return (
      <div className="p-6">
        <ErrorMessage onRetry={() => void me.refetch()}>Could not reach Liman.</ErrorMessage>
      </div>
    );
  }
  if (me.data === null) {
    return <SignInPage />;
  }
  return (
    <Routes>
      <Route element={<Layout user={me.data} />}>
        <Route index element={<HomePage />} />
        <Route path="apps/new" element={<NewAppPage />} />
        <Route path="apps/:id" element={<AppPage />} />
        <Route path="builds/:id" element={<BuildPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
