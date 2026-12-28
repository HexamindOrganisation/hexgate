import { Navigate, useLocation, useNavigate } from "react-router-dom";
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
import { useLogin, useRegister, useRequestVerify, useUser } from "@/lib/auth";
import { clearConsentReturn } from "@/lib/oauth_consent";

const SignUpSchema = z
  .object({
    email: z.string().email("Enter a valid email"),
    // FastAPI Users' default password rule is min length 8 — match here
    // so the client-side preview matches the server check exactly. When
    // we tighten server rules in Phase 3d-tail, update both in lock-step.
    password: z.string().min(8, "At least 8 characters"),
    confirm: z.string(),
  })
  .refine((v) => v.password === v.confirm, {
    message: "Passwords don't match",
    path: ["confirm"],
  });

type SignUpValues = z.infer<typeof SignUpSchema>;

export function SignUpPage() {
  const { user, loading } = useUser();
  const navigate = useNavigate();
  const register = useRegister();
  const login = useLogin();
  const requestVerify = useRequestVerify();
  // Where the user was headed before sign-in sent them here (an invite, an
  // MCP consent request): they land back there once the account exists.
  const from = (useLocation().state as { from?: string } | null)?.from;

  const form = useForm<SignUpValues>({
    resolver: zodResolver(SignUpSchema),
    defaultValues: { email: "", password: "", confirm: "" },
  });

  if (!loading && user) return <Navigate to={from ?? "/"} replace />;

  async function onSubmit(values: SignUpValues) {
    clearConsentReturn(); // as on SignIn: no stale consent stash survives
    try {
      // Three-step: create → log in → request the verification email
      // so the new user lands on the dashboard already signed in with
      // a verification token in their inbox.
      await register.mutateAsync({
        email: values.email,
        password: values.password,
      });
      await login.mutateAsync({
        email: values.email,
        password: values.password,
      });
      // Kick off verification — non-blocking; user already signed in.
      requestVerify.mutate(values.email);
      navigate(from ?? "/", { replace: true });
    } catch {
      // Error path renders via register.error / login.error below.
    }
  }

  const registerError = register.error;
  const duplicateEmail =
    registerError && extractDetail(registerError).includes("exists");
  const pending = register.isPending || login.isPending;

  return (
    <AuthShell
      title="Create your account"
      description="Email and password. We'll send a verification link."
      footer={
        <>
          Already have an account? <AuthLink to="/sign-in">Sign in</AuthLink>
        </>
      }
    >
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
        {register.isError && (
          <Alert variant="destructive">
            <AlertDescription>
              {duplicateEmail
                ? "An account with that email already exists. Try signing in instead."
                : "Could not create the account. Please try again."}
            </AlertDescription>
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
          <Label htmlFor="password">Password</Label>
          <Input
            id="password"
            type="password"
            autoComplete="new-password"
            {...form.register("password")}
          />
          {form.formState.errors.password && (
            <p className="text-xs text-deny">
              {form.formState.errors.password.message}
            </p>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="confirm">Confirm password</Label>
          <Input
            id="confirm"
            type="password"
            autoComplete="new-password"
            {...form.register("confirm")}
          />
          {form.formState.errors.confirm && (
            <p className="text-xs text-deny">
              {form.formState.errors.confirm.message}
            </p>
          )}
        </div>

        <Button type="submit" className="w-full" disabled={pending}>
          {pending ? "Creating…" : "Create account"}
        </Button>

        <AlternativeSignIns returnTo={from} />
      </form>
    </AuthShell>
  );
}

function extractDetail(err: unknown): string {
  if (err && typeof err === "object" && "detail" in err) {
    const d = (err as { detail: unknown }).detail;
    if (typeof d === "string") return d;
    if (typeof d === "object" && d !== null && "detail" in d) {
      const inner = (d as { detail: unknown }).detail;
      if (typeof inner === "string") return inner;
    }
  }
  return "";
}
