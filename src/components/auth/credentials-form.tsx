"use client";
import { useTranslations } from "next-intl";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { signIn } from "next-auth/react";
import { ErrorNotice } from "@/components/ui";
import { PasswordField } from "./password-fields";

export function CredentialsForm() {
  const t = useTranslations("auth");
  const router = useRouter();
  const submitting = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget;
    const values = new FormData(form);
    const email = String(values.get("email") || "")
      .trim()
      .toLowerCase();
    const password = String(values.get("password") || "");
    if (!email || !password || password.length > 128) {
      setError(t("invalidCredentials"));
      return;
    }
    submitting.current = true;
    setPending(true);
    setError("");
    try {
      const result = await signIn("credentials", {
        email,
        password,
        redirect: false,
        redirectTo: "/workspace",
      });
      // Never expose provider errors or use an untrusted callback URL.
      if (!result?.ok || result.error) {
        setError(t("invalidCredentials"));
      } else {
        form.reset();
        router.replace("/workspace");
        router.refresh();
      }
    } catch {
      setError(t("signInFailed"));
    } finally {
      const passwordInput = form.elements.namedItem("password");
      if (passwordInput instanceof HTMLInputElement) passwordInput.value = "";
      submitting.current = false;
      setPending(false);
    }
  }

  return (
    <form
      method="post"
      className="auth-form"
      onSubmit={submit}
      aria-busy={pending}
    >
      <ErrorNotice message={error} />
      <div className="field">
        <label htmlFor="login-email">{t("email")}</label>
        <input
          id="login-email"
          name="email"
          type="email"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          required
          disabled={pending}
        />
      </div>
      <PasswordField
        name="password"
        label={t("password")}
        autoComplete="current-password"
        disabled={pending}
        hint={t("passwordHint")}
      />
      <button className="button full-width" type="submit" disabled={pending}>
        {pending ? t("signingIn") : t("signIn")}
      </button>
    </form>
  );
}
