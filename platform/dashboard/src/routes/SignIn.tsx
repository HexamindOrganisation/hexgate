import {
  Link,
  Navigate,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router-dom";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  AuthLink,
  AuthShell,
  AlternativeSignIns,
} from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  SSO_FAILED,
  startSsoSignIn,
  useLogin,
  useSsoAvailable,
  useSsoDiscover,
  useUser,
} from "@/lib/auth";
import { pendingConsentReturn, stashConsentReturn } from "@/lib/oauth_consent";
import { ssoRequiredProvider, ssoSignInErrorMessage } from "@/lib/sso";

const SignInSchema = z.object({
  email: z.string().email("Enter a valid email"),
  password: z.string().min(1, "Required"),
});

type SignInValues = z.infer<typeof SignInSchema>;

/** The ``?error=`` the api's Google callback redirects here with when
 * Google's token or profile call fails (``GOOGLE_SIGNIN_FAILED`` in
 * platform/api/hexgate_api/features/auth/service.py). */
export const GOOGLE_SIGNIN_FAILED = "google_signin_failed";

export function SignInPage() {
  const { user, loading } = useUser();
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const errorParam = searchParams.get("error");
  // A failed Google or SSO sign-in comes back with no router state: this is a
  // retry, so it still returns to the consent page that started it.
  const retried =
    errorParam === SSO_FAILED || errorParam === GOOGLE_SIGNIN_FAILED;
  const from =
    (location.state as { from?: string } | null)?.from ??
    (retried ? (pendingConsentReturn() ?? undefined) : undefined);
  const login = useLogin();
  const ssoAvailable = useSsoAvailable();
  const sso = useSsoDiscover();

  const form = useForm<SignInValues>({
    resolver: zodResolver(SignInSchema),
    defaultValues: { email: "", password: "" },
  });

  // If a session already exists, bounce to wherever the user was trying
  // to reach (preserved by ProtectedRoute) — or the dashboard root.
  if (!loading && user) {
    return <Navigate to={from ?? "/"} replace />;
  }

  async function onSubmit(values: SignInValues) {
    // A stash an abandoned sign-in left must not take over; this one's own
    // consent page stays stashed, so a wrong password does not lose it.
    stashConsentReturn(from);
    sso.reset();
    try {
      await login.mutateAsync(values);
      navigate(from ?? "/", { replace: true });
    } catch (err) {
      const providerId = ssoRequiredProvider(err);
      // A failed start leaves the password error below on screen.
      if (providerId) {
        await startSsoSignIn(providerId, from).catch(() => undefined);
      }
      // Other errors surface via login.error below — no toast needed.
    }
  }

  async function onContinueWithSso() {
    if (!(await form.trigger("email"))) {
      form.setFocus("email");
      return;
    }
    login.reset();
    sso.mutate({ email: form.getValues("email"), returnTo: from });
  }

  // One message at a time: what this visit did wins over the URL's error.
  let error: React.ReactNode = null;
  if (login.isError) {
    error = ssoRequiredProvider(login.error) ? (
      "Your company requires single sign-on. Continue with SSO below."
    ) : (
      <>
        Incorrect email or password. Try again, or{" "}
        <Link to="/forgot-password" className="underline underline-offset-2">
          reset your password
        </Link>
        .
      </>
    );
  } else if (sso.isError) {
    error = ssoSignInErrorMessage(sso.error);
  } else if (sso.data === false) {
    error = "Your company has not set up SSO.";
  } else if (errorParam === GOOGLE_SIGNIN_FAILED) {
    error = "Google sign-in failed. Try again.";
  } else if (errorParam === SSO_FAILED) {
    // Any other parameter is ignored: the link may be anyone's.
    error = ssoSignInErrorMessage(null);
  }

  return (
    <AuthShell
      title="Sign in to Hexgate"
      description="Authorization infrastructure for AI agents."
      footer={
        <>
          No account?{" "}
          <AuthLink to="/sign-up" state={from ? { from } : undefined}>
            Create one
          </AuthLink>
        </>
      }
    >
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
        {error && (
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <div className="space-y-2">
          <Label htmlFor="email">Email</Label>
          <Input
            id="email"
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            {...form.register("email")}
          />
          {form.formState.errors.email && (
            <p className="text-xs text-deny">
              {form.formState.errors.email.message}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <div className="flex items-baseline justify-between">
            <Label htmlFor="password">Password</Label>
            <Link
              to="/forgot-password"
              className="text-xs text-muted-foreground underline-offset-2 hover:underline"
            >
              Forgot?
            </Link>
          </div>
          <Input
            id="password"
            type="password"
            autoComplete="current-password"
            {...form.register("password")}
          />
          {form.formState.errors.password && (
            <p className="text-xs text-deny">
              {form.formState.errors.password.message}
            </p>
          )}
        </div>

        <Button
          type="submit"
          className="w-full"
          disabled={login.isPending || !form.formState.isValid}
        >
          {login.isPending ? "Signing in…" : "Sign in"}
        </Button>

        <AlternativeSignIns returnTo={from}>
          {ssoAvailable && (
            <Button
              type="button"
              variant="outline"
              className="w-full"
              disabled={sso.isPending}
              onClick={onContinueWithSso}
            >
              {sso.isPending ? "Redirecting…" : "Continue with SSO"}
            </Button>
          )}
        </AlternativeSignIns>
      </form>
    </AuthShell>
  );
}
