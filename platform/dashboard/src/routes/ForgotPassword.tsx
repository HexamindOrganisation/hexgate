import { useForm } from "react-hook-form";
import { useNavigate } from "react-router-dom";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { MailCheck } from "lucide-react";

import { AuthLink, AuthShell } from "@/components/auth/AuthShell";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useForgotPassword } from "@/lib/auth";
import { ssoRequiredProvider } from "@/lib/sso";

const Schema = z.object({ email: z.string().email("Enter a valid email") });
type Values = z.infer<typeof Schema>;

export function ForgotPasswordPage() {
  const forgot = useForgotPassword();
  const navigate = useNavigate();
  const form = useForm<Values>({
    resolver: zodResolver(Schema),
    defaultValues: { email: "" },
  });

  async function onSubmit(values: Values) {
    // The backend returns 202 whether the email exists or not, so we don't
    // leak which addresses are registered, and the UI mirrors that opacity.
    // An address on a domain that enforces SSO has no password to reset,
    // registered or not, so take it there.
    await forgot.mutateAsync(values.email).catch((err: unknown) => {
      const provider = ssoRequiredProvider(err);
      if (provider) navigate(`/sso/start/${encodeURIComponent(provider)}`);
    });
  }

  if (forgot.isSuccess) {
    return (
      <AuthShell
        tone="success"
        icon={MailCheck}
        title="Check your email"
        description={
          <>
            If an account exists for {form.getValues("email")}, we just sent a
            reset link to it. Open it and follow the prompt within an hour.
          </>
        }
        footer={<AuthLink to="/sign-in">Back to sign in</AuthLink>}
      />
    );
  }

  return (
    <AuthShell
      title="Reset your password"
      description="Enter the email on your account and we'll send a reset link."
      footer={<AuthLink to="/sign-in">Back to sign in</AuthLink>}
    >
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4">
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
        <Button type="submit" className="w-full" disabled={forgot.isPending}>
          {forgot.isPending ? "Sending…" : "Send reset link"}
        </Button>
      </form>
    </AuthShell>
  );
}
