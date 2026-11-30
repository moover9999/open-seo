import {
  Outlet,
  createFileRoute,
  useMatch,
  useNavigate,
} from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import {
  clearLastProjectId,
  getLastProjectId,
  setLastProjectId,
} from "@/client/lib/active-project";
import { AuthErrorCard } from "@/client/components/AuthErrorCard";
import { getErrorCode } from "@/client/lib/error-messages";
import { getClientAuthMode } from "@/lib/auth-mode";
import {
  getCurrentAuthRedirectFromHref,
  getSignInSearch,
} from "@/lib/auth-redirect";
import { switchToProjectOrganization } from "@/serverFunctions/organization";
import { getProjectAccess } from "@/serverFunctions/projects";

export const Route = createFileRoute("/_app/p/$projectId")({
  // Everything under this subtree fetches its data client-side with
  // react-query, so SSR would only render empty chrome.
  ssr: false,
  component: ProjectLayout,
});

// Redirect-only guard, deliberately NOT a blocking beforeLoad: the shell
// renders immediately while the access check runs in the background, and the
// browser only switches organization or gets bounced if it lands on a project
// outside the active one (stale last-project id, foreign URL). Real authorization is enforced on every data
// call; nothing sensitive renders from this check.
// AUTH_MODE=torch_portal has no /sign-in page: a signed-out visitor, or one
// without the operator role, gets the portal sign-in card instead of a redirect.
function isTorchPortalAuthError(error: unknown) {
  const code = getErrorCode(error);
  return (
    getClientAuthMode() === "torch_portal" &&
    (code === "UNAUTHENTICATED" || code === "FORBIDDEN")
  );
}

function useProjectAccessRedirect(projectId: string) {
  const navigate = useNavigate();
  const access = useQuery({
    queryKey: ["projectAccess", projectId],
    queryFn: () => getProjectAccess({ data: { projectId } }),
    // A failed check redirects away — retrying would just delay it.
    retry: false,
    // One check per project per tab; a revoked project still dead-ends at
    // every data call, so there's nothing to re-validate here.
    staleTime: Infinity,
  });
  const error = access.error;
  useEffect(() => {
    if (!error || isTorchPortalAuthError(error)) return;
    if (getErrorCode(error) === "UNAUTHENTICATED") {
      void navigate({
        to: "/sign-in",
        search: getSignInSearch(
          getCurrentAuthRedirectFromHref(window.location.href),
        ),
        replace: true,
      });
      return;
    }
    // The project may be in another of the user's organizations (one an
    // agent set up before they signed up, or a teammate's): open it there.
    // Otherwise forget it if it's the remembered project, or the landing
    // redirect would bring the user straight back here.
    switchToProjectOrganization({ data: { projectId } }).then(
      () => window.location.reload(),
      () => {
        if (getLastProjectId() === projectId) clearLastProjectId();
        void navigate({ to: "/", replace: true });
      },
    );
  }, [error, navigate, projectId]);
  return { hasAccess: access.isSuccess, error };
}

function ProjectLayout() {
  const { projectId } = Route.useParams();
  const { hasAccess, error } = useProjectAccessRedirect(projectId);

  // Remember this as the last-visited project for the landing redirect, once
  // the access check confirms it's one of the org's projects.
  // Settings and its sub-pages are excluded: editing another project's
  // settings is administration, not a context switch, so it shouldn't change
  // which project the app opens next time. (An explicit choice still counts:
  // the switcher and project creation set it themselves, settings page or not.)
  const isSettingsPage =
    useMatch({
      from: "/_app/p/$projectId/settings",
      shouldThrow: false,
      select: () => true,
    }) ?? false;
  useEffect(() => {
    if (!hasAccess || isSettingsPage) return;
    setLastProjectId(projectId);
  }, [projectId, hasAccess, isSettingsPage]);

  if (isTorchPortalAuthError(error)) {
    return (
      <AuthErrorCard
        error={error}
        onRetry={() => window.location.reload()}
        fallback={null}
      />
    );
  }

  return <Outlet />;
}
