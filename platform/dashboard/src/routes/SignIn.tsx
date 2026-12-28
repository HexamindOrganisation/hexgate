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
  GoogleContinue,
} from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  startSsoSignIn,
  useLogin,
  useSsoAvailable,
  useSsoDiscover,
  useUser,
} from "@/lib/auth";
import { clearConsentReturn } from "@/lib/oauth_consent";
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

/** The ``?error=`` every failed SSO callback lands here with (platform/auth).
 * Any other parameter beside it is ignored: the link may be anyone's. */
export const SSO_FAILED = "sso_failed";

export function SignInPage() {
  const { user, loading } = useUser();
  const navigate = useNavigate();
  const location = useLocation();
  const from = (location.state as { from?: string } | null)?.from;
  const [searchParams] = useSearchParams();
  const errorParam = searchParams.get("error");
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
    // A password sign-in returns through router state; a stash an abandoned
    // Google sign-in left must not take over.
    clearConsentReturn();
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
    error = ssoSignInErrorMessage(null);
  }

  return (
    <AuthShell
      title="Sign in to Hexgate"
      description="Authorization infrastructure for AI agents."
      footer={
        <>
          No account? <AuthLink to="/sign-up">Create one</AuthLink>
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

        <GoogleContinue returnTo={from}>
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
        </GoogleContinue>
      </form>
    </AuthShell>
  );
}
