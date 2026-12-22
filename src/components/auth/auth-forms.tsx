"use client";

import { useActionState, useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Link from "@/components/ui/app-link";
import { SupportEmailLine } from "@/components/shared/support-email-line";
import type { ZodTypeAny } from "zod";
import {
  ArrowRight,
  AtSign,
  BadgeCheck,
  Check,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Fingerprint,
  Gamepad2,
  KeyRound,
  Loader2,
  LockKeyhole,
  MailCheck,
  Send,
  ShieldCheck,
  UserRound,
  X,
} from "lucide-react";
import {
  confirmEmailAction,
  confirmEmailCodeAction,
  finishPasswordResetAction,
  loginAction,
  oauthAction,
  registerAction,
  requestPasswordResetAction,
  resendConfirmationAction,
  verifyResetCodeAction,
  type AuthResult,
} from "@/lib/actions/auth";
import { FormRow, Input } from "@/components/ui/field";
import { finishPasskeySignInAction, startPasskeySignInAction } from "@/lib/actions/passkeys";
import { usePasskeySignInOffered } from "./auth-dialog-provider";
import { getPasskeyCredential, passkeyErrorMessage, passkeysSupported } from "@/lib/passkeys/webauthn-json";
import { safeNext } from "@/lib/safe-redirect";
import { useToast } from "@/components/ui/toast";
import {
  authValidationErrors,
  loginSchema,
  newPasswordSchema,
  registerSchema,
  resetRequestSchema,
} from "@/lib/validation/auth";
import { AuthCard } from "./auth-card";
import { DiscordIcon, GoogleIcon } from "./provider-icons";
import { AuthFlowLink } from "./auth-dialog-provider";

const initial: AuthResult = { ok: false };

function useClientValidation(schema: ZodTypeAny, serverState: AuthResult) {
  const [clientErrors, setClientErrors] = useState<Record<string, string>>({});
  const [editedFields, setEditedFields] = useState<Set<string>>(() => new Set());

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget;
    const result = schema.safeParse(Object.fromEntries(new FormData(form)));
    if (result.success) {
      setClientErrors({});
      setEditedFields(new Set());
      return;
    }

    event.preventDefault();
    const errors = authValidationErrors(result.error);
    setClientErrors(errors);
    const firstInvalidName = Object.keys(errors)[0];
    requestAnimationFrame(() => {
      const control = firstInvalidName ? form.elements.namedItem(firstInvalidName) : null;
      if (control instanceof HTMLElement) control.focus();
    });
  }

  function onInput(event: FormEvent<HTMLFormElement>) {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) || !target.name) return;
    const name = target.name;
    setEditedFields((current) => new Set(current).add(name));
    setClientErrors((current) => {
      if (!current[name]) return current;
      const next = { ...current };
      delete next[name];
      return next;
    });
  }

  return {
    onSubmit,
    onInput,
    errorFor(name: string) {
      return clientErrors[name] ?? (editedFields.has(name) ? undefined : serverState.errors?.[name]);
    },
    message: editedFields.size ? undefined : serverState.message,
  };
}

function FieldShell({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <div className="auth-field-shell">
      <span className="auth-field-icon" aria-hidden="true">{icon}</span>
      {children}
    </div>
  );
}

function PasswordInput({
  id,
  name,
  placeholder,
  autoComplete,
  error,
  strength = false,
  onValueChange,
}: {
  id: string;
  name: string;
  placeholder: string;
  autoComplete: "current-password" | "new-password";
  error?: string;
  strength?: boolean;
  onValueChange?: (value: string) => void;
}) {
  const [visible, setVisible] = useState(false);
  const [value, setValue] = useState("");
  const describedBy = [error ? `${id}-error` : null, strength ? `${id}-strength` : null].filter(Boolean).join(" ") || undefined;
  return (
    <>
      <FieldShell icon={<LockKeyhole size={17} />}>
        <Input
          id={id}
          name={name}
          type={visible ? "text" : "password"}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            onValueChange?.(event.target.value);
          }}
          placeholder={placeholder}
          autoComplete={autoComplete}
          required
          minLength={autoComplete === "new-password" ? 8 : undefined}
          maxLength={128}
          spellCheck={false}
          aria-invalid={Boolean(error)}
          aria-describedby={describedBy}
          className="auth-field auth-password-field"
        />
        <button
          type="button"
          onClick={() => setVisible((current) => !current)}
          className="auth-password-toggle"
          aria-label={visible ? "Hide password" : "Show password"}
          title={visible ? "Hide password" : "Show password"}
        >
          {visible ? <EyeOff size={17} /> : <Eye size={17} />}
        </button>
      </FieldShell>
      {strength && <PasswordStrength id={`${id}-strength`} value={value} />}
    </>
  );
}

function PasswordStrength({ id, value }: { id: string; value: string }) {
  // Same scoring + label set as the dashboard's PasswordStrengthMini
  // (account-security.tsx), so the strength meter reads identically whether
  // you're setting a password here or from account settings.
  const score = value
    ? [value.length >= 8, value.length >= 12, /[a-z]/.test(value) && /[A-Z]/.test(value), /[^a-zA-Z]/.test(value)].filter(Boolean).length
    : 0;
  const labels = ["Too short", "Weak", "Fair", "Good", "Strong"];
  return (
    <div id={id} className="auth-password-strength" data-score={score} aria-live="polite">
      <span className="sr-only">Password strength: {labels[score]}</span>
      <div aria-hidden="true">
        {[1, 2, 3, 4].map((segment) => <i key={segment} className={segment <= score ? "is-filled" : undefined} />)}
      </div>
      {value && <p>{labels[score]}</p>}
    </div>
  );
}

function PasswordRules({ value }: { value: string }) {
  const rules = [
    ["8+ characters", value.length >= 8],
    ["Uppercase", /[A-Z]/.test(value)],
    ["Lowercase", /[a-z]/.test(value)],
    ["Number", /[0-9]/.test(value)],
    ["Symbol", /[^a-zA-Z0-9]/.test(value)],
  ] as const;

  return (
    <div className="auth-password-rules" aria-label="Password requirements" aria-live="polite">
      {rules.map(([label, met]) => (
        <span key={label} className={met ? "is-met" : undefined}>
          <i aria-hidden="true">{met && <Check size={10} strokeWidth={3} />}</i>
          {label}
        </span>
      ))}
    </div>
  );
}

function AuthMessage({ message }: { message?: string }) {
  return message ? <p className="auth-form-message" role="alert">{message}</p> : null;
}

/**
 * `autoSubmit` sends the form as soon as the sixth digit is in, the way most
 * sign-in screens do. Leave it off where the code confirms something that
 * cannot be undone, so that still takes a deliberate button press.
 */
export function OtpInput({ id, name, error, autoSubmit = false }: { id: string; name: string; error?: string; autoSubmit?: boolean }) {
  const [value, setValue] = useState("");
  const [focused, setFocused] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  // The code already sent, so a re-render never sends the same one twice.
  const submitted = useRef("");

  useEffect(() => {
    if (!autoSubmit) return;
    if (value.length < 6) {
      submitted.current = "";
      return;
    }
    if (submitted.current === value) return;
    submitted.current = value;
    root.current?.closest("form")?.requestSubmit();
  }, [autoSubmit, value]);

  return (
    <div ref={root} className="auth-otp" data-focused={focused || undefined} data-invalid={Boolean(error) || undefined}>
      <Input
        id={id}
        name={name}
        type="text"
        inputMode="numeric"
        pattern="[0-9]{6}"
        maxLength={6}
        required
        value={value}
        onChange={(event) => setValue(event.target.value.replace(/\D/g, "").slice(0, 6))}
        onKeyDown={(event) => {
          // After a refused code the boxes are still full: the next digit
          // starts a new code instead of being swallowed by maxLength.
          if (!autoSubmit || value.length < 6 || submitted.current !== value) return;
          if (!/^[0-9]$/.test(event.key) || event.ctrlKey || event.metaKey || event.altKey) return;
          event.preventDefault();
          setValue(event.key);
        }}
        onPaste={(event) => {
          const digits = event.clipboardData.getData("text").replace(/\D/g, "").slice(0, 6);
          if (!digits) return;
          event.preventDefault();
          setValue(digits);
        }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        autoComplete="one-time-code"
        aria-label="Six-digit verification code"
        aria-invalid={Boolean(error)}
        aria-describedby={`${id}-hint${error ? ` ${id}-error` : ""}`}
        className="auth-otp-native"
      />
      <div className="auth-otp-cells" aria-hidden="true">
        {Array.from({ length: 6 }, (_, index) => {
          const digit = value[index] ?? "";
          const active = focused && index === Math.min(value.length, 5);
          return (
            <span key={index} className={active ? "is-active" : digit ? "is-filled" : undefined}>
              {digit || <i />}
            </span>
          );
        })}
      </div>
      <p id={`${id}-hint`} className="auth-otp-hint">
        Paste the full code or type one digit at a time.
      </p>
    </div>
  );
}

function RecoveryProgress({ step }: { step: 1 | 2 | 3 }) {
  const steps = ["Account", "Verify", "Reset"];
  return (
    <ol className="auth-recovery-progress" aria-label={`Password recovery, step ${step} of 3`}>
      {steps.map((label, index) => {
        const number = index + 1;
        const state = number < step ? "complete" : number === step ? "current" : "upcoming";
        return (
          <li key={label} data-state={state} aria-current={state === "current" ? "step" : undefined}>
            <span>{state === "complete" ? <Check size={12} strokeWidth={3} /> : number}</span>
            <small>{label}</small>
          </li>
        );
      })}
    </ol>
  );
}

function CodeDestination({ email, purpose }: { email: string; purpose: string }) {
  return (
    <div className="auth-code-destination">
      <span><MailCheck size={19} /></span>
      <div>
        <small>{purpose}</small>
        <strong>{email}</strong>
      </div>
      <i aria-hidden="true" />
    </div>
  );
}

function SocialButtons({ next = "/", mode = "login" }: { next?: string; mode?: "login" | "register" }) {
  const [googleState, googleAction, googlePending] = useActionState(oauthAction, initial);
  const [discordState, discordAction, discordPending] = useActionState(oauthAction, initial);
  const message = googleState.message ?? discordState.message;
  return (
    <>
      <div className="auth-providers">
        <form action={googleAction}>
          <input type="hidden" name="provider" value="google" />
          <input type="hidden" name="next" value={next} />
          <button type="submit" disabled={googlePending || discordPending} className="auth-provider-button" aria-label={`${mode === "register" ? "Sign up" : "Continue"} with Google`}>
            {googlePending ? <Loader2 size={17} className="animate-spin" /> : <GoogleIcon className="h-[18px] w-[18px]" />}
            <span>Google</span>
          </button>
        </form>
        <form action={discordAction}>
          <input type="hidden" name="provider" value="discord" />
          <input type="hidden" name="next" value={next} />
          <button type="submit" disabled={googlePending || discordPending} className="auth-provider-button" aria-label={`${mode === "register" ? "Sign up" : "Continue"} with Discord`}>
            {discordPending ? <Loader2 size={17} className="animate-spin" /> : <DiscordIcon className="h-[18px] w-[18px]" />}
            <span>Discord</span>
          </button>
        </form>
      </div>
      <AuthMessage message={message} />
    </>
  );
}

/** Browser passkey support never changes while the page is open. */
const noSubscription = () => () => {};

/**
 * "Sign in with a passkey", shown only when Settings > Passkey Sign-in is on
 * and this browser can use passkeys. The passkey picks the account, so no
 * email is needed; "Remember me" is read from the password form beside it.
 */
function PasskeySignIn({ next }: { next?: string }) {
  // The setting arrives with the page (root layout → AuthDialogProvider), and
  // browser support is read synchronously, so the button renders with the
  // rest of the form instead of popping in after a round trip.
  const offered = usePasskeySignInOffered();
  const supported = useSyncExternalStore(noSubscription, passkeysSupported, () => false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | undefined>();

  if (!offered || !supported) return null;

  const signIn = async () => {
    setPending(true);
    setMessage(undefined);
    let leaving = false;
    try {
      const started = await startPasskeySignInAction();
      if (!started.ok) {
        setMessage(started.message);
        return;
      }
      let credential: Record<string, unknown>;
      try {
        credential = await getPasskeyCredential(started.options);
      } catch (error) {
        setMessage(passkeyErrorMessage(error, "sign in") ?? undefined);
        return;
      }
      const remember = (document.getElementById("remember") as HTMLInputElement | null)?.checked ?? false;
      const result = await finishPasskeySignInAction({ challengeId: started.challengeId, credential, remember, next });
      if (!result.ok) {
        setMessage(result.message);
        return;
      }
      // A full page load, so the next page (often /two-factor) renders with the new session.
      // The server already passed the path through safeNext; checking it again
      // here and pinning it to this origin keeps the browser on this site even
      // if that ever changed.
      leaving = true;
      window.location.assign(`${window.location.origin}${safeNext(result.redirectTo)}`);
    } finally {
      // Stay "waiting" while the next page loads, so the button cannot be pressed twice.
      if (!leaving) setPending(false);
    }
  };

  return (
    <>
      <button type="button" onClick={() => void signIn()} disabled={pending} className="auth-provider-button w-full">
        {pending ? <Loader2 size={17} className="animate-spin" /> : <Fingerprint size={18} />}
        <span>{pending ? "Waiting for your passkey…" : "Sign in with a passkey"}</span>
      </button>
      <AuthMessage message={message} />
    </>
  );
}

function AuthDivider() {
  return (
    <div className="auth-divider">
      <span /> <p>or use email</p> <span />
    </div>
  );
}

function ResendConfirmationRow({ email }: { email: string }) {
  const [state, action, pending] = useActionState(resendConfirmationAction, initial);
  const [cooldown, setCooldown] = useState(0);
  const { toast } = useToast();

  useEffect(() => {
    if (state.ok && state.message) {
      toast(state.message, "success");
      setCooldown(RESEND_COOLDOWN_SECONDS);
    } else if (!state.ok && state.message) {
      toast(state.message, "error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  useEffect(() => {
    if (cooldown === 0) return;
    const id = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(id);
  }, [cooldown]);

  return (
    <form action={action} className="auth-resend-row">
      <input type="hidden" name="email" value={email} />
      <button type="submit" disabled={pending || cooldown > 0} className="btn btn-ghost auth-submit disabled:opacity-60">
        {pending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
        {pending ? "Sending…" : cooldown > 0 ? `Resend confirmation in ${cooldown}s` : "Resend confirmation email"}
      </button>
    </form>
  );
}

export function LoginForm({ next }: { next?: string }) {
  const [state, action, pending] = useActionState(loginAction, initial);
  const validation = useClientValidation(loginSchema, state);
  const emailError = validation.errorFor("identifier");
  const passwordError = validation.errorFor("password");
  // React resets the form once the action resolves. The email is controlled so
  // it survives a rejected attempt; the password is deliberately cleared (by
  // remounting PasswordInput) and refocused so the retry starts in the right
  // field. Client-side validation calls preventDefault, so `state` only ever
  // changes on a genuine server rejection.
  const [email, setEmail] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (state.ok || (!state.message && !state.errors)) return;
    setAttempt((current) => current + 1);
    requestAnimationFrame(() => document.getElementById("password")?.focus());
  }, [state]);
  return (
    <div className="auth-form-stack">
      <SocialButtons next={next} />
      <PasskeySignIn next={next} />
      <AuthDivider />
      <form action={action} className="auth-form auth-login-form" noValidate onSubmit={validation.onSubmit} onInput={validation.onInput}>
        {next && <input type="hidden" name="next" value={next} />}
        <FormRow label="Email or username" htmlFor="identifier" error={emailError}>
          <FieldShell icon={<UserRound size={17} />}>
            <Input id="identifier" name="identifier" type="text" required maxLength={254} placeholder="you@example.com or username" autoComplete="username" inputMode="text" value={email} onChange={(event) => setEmail(event.target.value)} aria-invalid={Boolean(emailError)} aria-describedby={emailError ? "identifier-error" : undefined} className="auth-field" />
          </FieldShell>
        </FormRow>
        <FormRow label="Password" htmlFor="password" error={passwordError}>
          <PasswordInput key={attempt} id="password" name="password" placeholder="Enter your password" autoComplete="current-password" error={passwordError} />
        </FormRow>
        <AuthMessage message={validation.message} />
        <div className="auth-form-options">
          <label className="auth-remember">
            <input type="checkbox" id="remember" name="remember" />
            <span>Remember me</span>
          </label>
          <AuthFlowLink view="forgot-password" href="/forgot-password">Forgot password?</AuthFlowLink>
        </div>
        <button type="submit" disabled={pending} className="btn btn-primary auth-submit auth-account-submit disabled:opacity-70">
          <span className="auth-account-submit-icon">
            {pending ? <Loader2 size={17} className="animate-spin" /> : <KeyRound size={17} />}
          </span>
          <span className="auth-account-submit-copy">
            <strong>{pending ? "Signing in…" : "Log in"}</strong>
            <small>Continue your Mazora journey</small>
          </span>
          <span className="auth-account-submit-arrow" aria-hidden="true"><ArrowRight size={17} /></span>
        </button>
        <div className="auth-login-trust" aria-label="Secure sign in">
          <span><ShieldCheck size={14} /> Protected session</span>
          <span><i /> Mazora services online</span>
        </div>
      </form>
      {state.unverifiedEmail && <ResendConfirmationRow email={state.unverifiedEmail} />}
      <p className="auth-switch-copy">
        <span>New to Mazora?</span>
        <AuthFlowLink view="register" href="/register">Create an account</AuthFlowLink>
      </p>
    </div>
  );
}

function LegalPreviewModal({
  type,
  onClose,
}: {
  type: "rules" | "terms";
  onClose: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) return null;
  const isRules = type === "rules";

  return createPortal(
    <div
      className="fixed inset-0 z-[600] flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fade-in"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-xl max-h-[85vh] flex flex-col rounded-2xl border border-white/15 bg-[#120a21] text-white shadow-2xl overflow-hidden animate-scale-up"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-white/10 px-6 py-4 bg-white/5">
          <div className="flex items-center gap-2.5">
            <span className="grid h-8 w-8 place-items-center rounded-lg bg-accent/20 text-accent-bright">
              {isRules ? <ShieldCheck size={18} /> : <FileText size={18} />}
            </span>
            <h3 className="font-display text-lg font-bold">
              {isRules ? "Community Rules Preview" : "Terms of Service Preview"}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="grid h-8 w-8 place-items-center rounded-lg text-white/60 hover:bg-white/10 hover:text-white transition-colors"
            aria-label="Close preview"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-4 text-sm leading-relaxed text-white/80">
          {isRules ? (
            <>
              <p className="text-white/60 text-xs">
                Our rules keep the network fair, friendly, and fun for everyone.
              </p>
              <div className="space-y-3">
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">1. Respect & Courtesy</h4>
                  <p className="text-xs text-white/70">
                    No harassment, hate speech, toxicity, or personal attacks across server chat, Discord, or forums.
                  </p>
                </div>
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">2. Fair Play & Anti-Cheat</h4>
                  <p className="text-xs text-white/70">
                    Hacked clients, X-Ray, macros, auto-clickers, and bug exploitation are strictly prohibited.
                  </p>
                </div>
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">3. Chat & Advertising</h4>
                  <p className="text-xs text-white/70">
                    No spamming, advertising external servers, or sharing unsafe/malicious links.
                  </p>
                </div>
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">4. Account & Trading</h4>
                  <p className="text-xs text-white/70">
                    Real-money trading (RMT) outside the official Mazora store is forbidden. Keep account details secure.
                  </p>
                </div>
              </div>
            </>
          ) : (
            <>
              <p className="text-white/60 text-xs">
                By using Mazora Network, you agree to these fundamental terms.
              </p>
              <div className="space-y-3">
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">1. Acceptance of Terms</h4>
                  <p className="text-xs text-white/70">
                    By registering or accessing Mazora services, you agree to comply with our Terms & Community Rules.
                  </p>
                </div>
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">2. Account Responsibility</h4>
                  <p className="text-xs text-white/70">
                    You are solely responsible for activities on your account. Keep passwords and tokens confidential.
                  </p>
                </div>
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">3. Virtual Items & Purchases</h4>
                  <p className="text-xs text-white/70">
                    All store purchases are final digital licenses. Chargebacks or fraud lead to permanent account suspension.
                  </p>
                </div>
                <div className="rounded-xl border border-white/10 bg-white/5 p-3.5">
                  <h4 className="font-bold text-white mb-1">4. Service Availability & Resets</h4>
                  <p className="text-xs text-white/70">
                    Mazora reserves the right to perform network maintenance, seasonal resets, or updates as necessary.
                  </p>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-white/10 px-6 py-4 bg-white/5">
          <Link
            href={isRules ? "/rules" : "/terms"}
            target="_blank"
            rel="noreferrer"
            className="text-xs text-accent-bright hover:underline flex items-center gap-1"
          >
            Open full {isRules ? "Rulebook" : "Terms"} in new tab <ExternalLink size={12} />
          </Link>
          <button
            type="button"
            onClick={onClose}
            className="btn btn-primary text-xs py-1.5 px-4"
          >
            Understand & Close
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

export function RegisterForm({ onRegistered }: { onRegistered: (email: string) => void }) {
  const [state, action, pending] = useActionState(registerAction, initial);
  const [passwordValue, setPasswordValue] = useState("");
  const [email, setEmail] = useState("");
  // Controlled so they survive a rejected submit (e.g. a taken username) instead
  // of being wiped — React resets uncontrolled form fields after a form action,
  // which is why the email above is controlled too.
  const [displayName, setDisplayName] = useState("");
  const [username, setUsername] = useState("");
  const [previewType, setPreviewType] = useState<"rules" | "terms" | null>(null);
  const validation = useClientValidation(registerSchema, state);
  const displayNameError = validation.errorFor("displayName");
  const usernameError = validation.errorFor("username");
  const emailError = validation.errorFor("email");
  const passwordError = validation.errorFor("password");
  const confirmError = validation.errorFor("confirm");
  const termsError = validation.errorFor("terms");

  useEffect(() => {
    if (state.ok) onRegistered(email);
    // Only fire once the server confirms success — not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.ok]);

  const handleOpenPreview = (e: React.MouseEvent, type: "rules" | "terms") => {
    e.preventDefault();
    e.stopPropagation();
    setPreviewType(type);
  };

  return (
    <div className="auth-form-stack auth-register-stack">
      <SocialButtons mode="register" />
      <AuthDivider />
      <form action={action} className="auth-form auth-register-form" noValidate onSubmit={validation.onSubmit} onInput={validation.onInput}>
        <div className="auth-register-grid">
          <FormRow label="Display name" htmlFor="displayName" error={displayNameError}>
            <FieldShell icon={<UserRound size={17} />}>
              <Input id="displayName" name="displayName" required minLength={2} maxLength={32} placeholder="Your name" autoComplete="name" spellCheck={false} value={displayName} onChange={(event) => setDisplayName(event.target.value)} aria-invalid={Boolean(displayNameError)} aria-describedby={displayNameError ? "displayName-error" : undefined} className="auth-field" />
            </FieldShell>
          </FormRow>
          <FormRow label="Minecraft username" htmlFor="username" error={usernameError}>
            <FieldShell icon={<Gamepad2 size={17} />}>
              <Input id="username" name="username" required minLength={3} maxLength={16} pattern="[A-Za-z0-9_]+" placeholder="NovaCrafter" autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={(event) => setUsername(event.target.value)} aria-invalid={Boolean(usernameError)} aria-describedby={usernameError ? "username-error" : undefined} className="auth-field" />
            </FieldShell>
          </FormRow>
        </div>
        <FormRow label="Email address" htmlFor="email" error={emailError}>
          <FieldShell icon={<AtSign size={17} />}>
            <Input id="email" name="email" type="email" required maxLength={254} placeholder="you@example.com" autoComplete="email" inputMode="email" value={email} onChange={(event) => setEmail(event.target.value)} aria-invalid={Boolean(emailError)} aria-describedby={emailError ? "email-error" : undefined} className="auth-field" />
          </FieldShell>
        </FormRow>
        <div className="auth-register-grid auth-register-passwords">
          <FormRow label="Create password" htmlFor="password" error={passwordError}>
            <PasswordInput id="password" name="password" placeholder="Create password" autoComplete="new-password" error={passwordError} onValueChange={setPasswordValue} />
          </FormRow>
          <FormRow label="Confirm password" htmlFor="confirm" error={confirmError}>
            <PasswordInput id="confirm" name="confirm" placeholder="Repeat password" autoComplete="new-password" error={confirmError} />
          </FormRow>
        </div>
        <PasswordRules value={passwordValue} />
        <label className="auth-terms auth-register-terms">
          <input type="checkbox" name="terms" required aria-invalid={Boolean(termsError)} aria-describedby={termsError ? "terms-error" : undefined} />
          <span>
            I agree to the{" "}
            <a
              href="/rules"
              target="_blank"
              rel="noreferrer"
              onClick={(e) => handleOpenPreview(e, "rules")}
              className="text-accent-bright hover:underline cursor-pointer"
            >
              community rules
            </a>{" "}
            and{" "}
            <a
              href="/terms"
              target="_blank"
              rel="noreferrer"
              onClick={(e) => handleOpenPreview(e, "terms")}
              className="text-accent-bright hover:underline cursor-pointer"
            >
              terms of service
            </a>.
            {termsError && <small id="terms-error" role="alert">{termsError}</small>}
          </span>
        </label>
        <AuthMessage message={validation.message} />
        <button type="submit" disabled={pending} className="btn btn-primary auth-submit auth-account-submit disabled:opacity-70">
          <span className="auth-account-submit-icon">
            {pending ? <Loader2 size={17} className="animate-spin" /> : <BadgeCheck size={17} />}
          </span>
          <span className="auth-account-submit-copy">
            <strong>{pending ? "Creating account…" : "Create account"}</strong>
            <small>Start your Mazora journey</small>
          </span>
          <span className="auth-account-submit-arrow" aria-hidden="true"><ArrowRight size={17} /></span>
        </button>
      </form>
      <p className="auth-switch-copy">
        <span>Already have an account?</span>
        <AuthFlowLink view="login" href="/login">Log in</AuthFlowLink>
      </p>

      {previewType && (
        <LegalPreviewModal type={previewType} onClose={() => setPreviewType(null)} />
      )}
    </div>
  );
}

/**
 * The "check your inbox" step for a new signup: enter the 6-digit code from the
 * confirmation email. Mirrors VerifyResetCodeForm — on success the action
 * verifies the account, establishes a session, and redirects, so there is no
 * onVerified callback (the browser navigates away).
 */
export function VerifyEmailCodeForm({ email }: { email: string }) {
  const [state, action, pending] = useActionState(confirmEmailCodeAction, initial);
  const [resendState, resendAction, resendPending] = useActionState(resendConfirmationAction, initial);
  const [cooldown, setCooldown] = useState(0);
  const { toast } = useToast();
  const tokenError = state.errors?.token;

  useEffect(() => {
    if (resendState.ok && resendState.message) {
      toast(resendState.message, "success");
      setCooldown(RESEND_COOLDOWN_SECONDS);
    } else if (!resendState.ok && resendState.message) {
      toast(resendState.message, "error");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resendState]);

  useEffect(() => {
    if (cooldown === 0) return;
    const id = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(id);
  }, [cooldown]);

  // The code was right and the email is confirmed, but this browser is not the
  // one that registered the account, so the action kept no session and removed
  // the password: the next step is choosing one, not logging in. The code is
  // spent, so the boxes and the resend row would only invite another try that
  // cannot work.
  if (state.ok && state.message) return <UnprovenConfirmation message={state.message} />;

  return (
    <>
      <form action={action} className="auth-form" noValidate>
        <input type="hidden" name="email" value={email} />
        <CodeDestination email={email} purpose="Verification code sent to" />
        <FormRow label="6-digit code" htmlFor="confirm-token" error={tokenError}>
          <OtpInput id="confirm-token" name="token" error={tokenError} autoSubmit />
        </FormRow>
        <AuthMessage message={state.message} />
        <button type="submit" disabled={pending} className="btn btn-primary auth-submit disabled:opacity-70">
          {pending ? <Loader2 size={17} className="animate-spin" /> : <BadgeCheck size={17} />} Verify email <ArrowRight size={16} className="ml-auto" />
        </button>
      </form>
      <form action={resendAction} className="auth-resend-row">
        <input type="hidden" name="email" value={email} />
        <button type="submit" disabled={resendPending || cooldown > 0} className="btn btn-ghost auth-submit disabled:opacity-60">
          {resendPending ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />}
          {resendPending ? "Sending…" : cooldown > 0 ? `Resend code in ${cooldown}s` : "Resend code"}
        </button>
      </form>
    </>
  );
}

function RequestResetCodeForm({ onSent }: { onSent: (email: string) => void }) {
  const [state, action, pending] = useActionState(requestPasswordResetAction, initial);
  const [email, setEmail] = useState("");
  const validation = useClientValidation(resetRequestSchema, state);
  const emailError = validation.errorFor("email");

  useEffect(() => {
    if (state.ok) onSent(email);
    // Only fire when the server confirms the request went through — not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.ok]);

  return (
    <form action={action} className="auth-form" noValidate onSubmit={validation.onSubmit} onInput={validation.onInput}>
      <RecoveryProgress step={1} />
      <div className="auth-recovery-callout">
        <span><ShieldCheck size={18} /></span>
        <p><strong>Private recovery</strong> We&apos;ll only use this address to send your one-time security code.</p>
      </div>
      <FormRow label="Account email" htmlFor="email" error={emailError}>
        <FieldShell icon={<AtSign size={17} />}>
          <Input
            id="email"
            name="email"
            type="email"
            required
            maxLength={254}
            placeholder="you@example.com"
            autoComplete="email"
            inputMode="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            aria-invalid={Boolean(emailError)}
            aria-describedby={emailError ? "email-error" : undefined}
            className="auth-field"
          />
        </FieldShell>
      </FormRow>
      <AuthMessage message={validation.message} />
      <button type="submit" disabled={pending} className="btn btn-primary auth-submit disabled:opacity-70">
        {pending ? <Loader2 size={17} className="animate-spin" /> : <Send size={17} />} Send code <ArrowRight size={16} className="ml-auto" />
      </button>
      <p className="auth-switch-copy">Remembered it? <AuthFlowLink view="login" href="/login">Log in</AuthFlowLink></p>
    </form>
  );
}

const RESEND_COOLDOWN_SECONDS = 60;

function VerifyResetCodeForm({ email, onVerified }: { email: string; onVerified: () => void }) {
  const [state, action, pending] = useActionState(verifyResetCodeAction, initial);
  const [resendState, resendAction, resendPending] = useActionState(requestPasswordResetAction, initial);
  const [cooldown, setCooldown] = useState(RESEND_COOLDOWN_SECONDS);
  const { toast } = useToast();
  const tokenError = state.errors?.token;

  useEffect(() => {
    if (state.ok) onVerified();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.ok]);

  useEffect(() => {
    if (resendState.ok) {
      toast("A new code has been sent.", "success");
      setCooldown(RESEND_COOLDOWN_SECONDS);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resendState.ok]);

  useEffect(() => {
    if (cooldown === 0) return;
    const id = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(id);
  }, [cooldown]);

  return (
    <>
      <form action={action} className="auth-form" noValidate>
        <input type="hidden" name="email" value={email} />
        <RecoveryProgress step={2} />
        <CodeDestination email={email} purpose="Recovery code sent to" />
        <FormRow label="6-digit code" htmlFor="reset-token" error={tokenError}>
          <OtpInput id="reset-token" name="token" error={tokenError} autoSubmit />
        </FormRow>
        <AuthMessage message={state.message} />
        <button type="submit" disabled={pending} className="btn btn-primary auth-submit disabled:opacity-70">
          {pending ? <Loader2 size={17} className="animate-spin" /> : <BadgeCheck size={17} />} Verify code <ArrowRight size={16} className="ml-auto" />
        </button>
      </form>
      <form action={resendAction} className="auth-resend-row">
        <input type="hidden" name="email" value={email} />
        <button type="submit" disabled={resendPending || cooldown > 0} className="btn btn-ghost auth-submit disabled:opacity-60">
          {resendPending ? (
            <Loader2 size={16} className="animate-spin" />
          ) : (
            <Send size={16} />
          )}
          {resendPending ? "Sending…" : cooldown > 0 ? `Resend code in ${cooldown}s` : "Resend code"}
        </button>
      </form>
    </>
  );
}

/**
 * Password reset for an account with two-step verification: the emailed code
 * is not enough on its own, so the form also asks for the authenticator code
 * (or a recovery code) once the server says so. The typed passwords stay put.
 */
function ResetTwoFactorFields({ state }: { state: AuthResult }) {
  const [useRecovery, setUseRecovery] = useState(false);
  if (!state.needsTwoFactor) return null;
  const mfaError = state.errors?.mfaCode;
  const recoveryError = state.errors?.recoveryCode;

  return (
    <div className="grid gap-3 rounded-2xl border border-accent/30 bg-accent/5 p-4">
      <p className="flex items-center gap-2 text-sm font-semibold text-ink">
        <ShieldCheck size={16} className="text-accent-bright" aria-hidden="true" /> Two-step verification
      </p>
      {useRecovery ? (
        <FormRow label="Recovery code" htmlFor="reset-recovery-code" error={recoveryError}>
          <Input
            id="reset-recovery-code"
            name="recoveryCode"
            placeholder="XXXXX-XXXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={20}
            aria-invalid={Boolean(recoveryError)}
            className="auth-field font-mono tracking-widest"
          />
        </FormRow>
      ) : (
        <>
          <OtpInput id="reset-mfa-code" name="mfaCode" error={mfaError} />
          {mfaError ? (
            <p id="reset-mfa-code-error" className="text-sm text-danger" role="alert">
              {mfaError}
            </p>
          ) : null}
        </>
      )}
      <button
        type="button"
        onClick={() => setUseRecovery((value) => !value)}
        className="justify-self-start text-xs font-semibold text-accent-bright hover:underline"
      >
        {useRecovery ? "Use your authenticator app instead" : "Lost your phone? Use a recovery code"}
      </button>
      {useRecovery ? (
        <p className="text-xs leading-relaxed text-muted">
          Each recovery code works once. Two-step verification stays on.
        </p>
      ) : null}
    </div>
  );
}

function NewPasswordAfterResetForm({ onDone }: { onDone: () => void }) {
  const [state, action, pending] = useActionState(finishPasswordResetAction, initial);
  const validation = useClientValidation(newPasswordSchema, state);
  const passwordError = validation.errorFor("password");
  const confirmError = validation.errorFor("confirm");

  useEffect(() => {
    if (state.ok) onDone();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.ok]);

  return (
    <form action={action} className="auth-form" noValidate onSubmit={validation.onSubmit} onInput={validation.onInput}>
      <RecoveryProgress step={3} />
      <FormRow label="New password" htmlFor="reset-new-password" error={passwordError}>
        <PasswordInput id="reset-new-password" name="password" placeholder="Create a secure password" autoComplete="new-password" error={passwordError} strength />
      </FormRow>
      <FormRow label="Confirm new password" htmlFor="reset-new-confirm" error={confirmError}>
        <PasswordInput id="reset-new-confirm" name="confirm" placeholder="Repeat your new password" autoComplete="new-password" error={confirmError} />
      </FormRow>
      <ResetTwoFactorFields state={state} />
      <AuthMessage message={validation.message} />
      <button type="submit" disabled={pending} className="btn btn-primary auth-submit disabled:opacity-70">
        {pending ? <Loader2 size={17} className="animate-spin" /> : <KeyRound size={17} />} Reset password <ArrowRight size={16} className="ml-auto" />
      </button>
    </form>
  );
}

type ForgotStep = "email" | "code" | "password" | "done";

export function ForgotPasswordFlow() {
  const [step, setStep] = useState<ForgotStep>("email");
  const [email, setEmail] = useState("");

  if (step === "code") {
    return (
      <AuthCard kicker="Account recovery" title="Check your inbox." subtitle="Enter the one-time code to prove this account belongs to you.">
        <VerifyResetCodeForm email={email} onVerified={() => setStep("password")} />
        <SupportEmailLine lead="Can't get into your inbox?" className="mt-5" />
      </AuthCard>
    );
  }

  if (step === "password") {
    return (
      <AuthCard kicker="Account recovery" title="Secure your account." subtitle="Your code is confirmed. Finish with a new, unique password.">
        <NewPasswordAfterResetForm onDone={() => setStep("done")} />
      </AuthCard>
    );
  }

  if (step === "done") {
    return (
      <AuthCard kicker="Account recovery" title="Password updated." subtitle="You can now log in with your new password.">
        <div className="auth-success-state">
          <span><ShieldCheckIcon /></span>
          <h2>All set</h2>
          <p>Your password has been reset. Log in with your new password to continue.</p>
          <AuthFlowLink view="login" href="/login" className="btn btn-primary auth-submit">
            Back to login <ArrowRight size={16} />
          </AuthFlowLink>
        </div>
      </AuthCard>
    );
  }

  return (
    <AuthCard kicker="Account recovery" title="Let’s get you back in." subtitle="Start with the email connected to your Mazora account.">
      <RequestResetCodeForm
        onSent={(sentEmail) => {
          setEmail(sentEmail);
          setStep("code");
        }}
      />
      <SupportEmailLine lead="Can't get into your inbox?" className="mt-5" />
    </AuthCard>
  );
}

export function PasswordResetForm() {
  // finishPasswordResetAction (not updatePasswordAction): this page is reached
  // via the recovery fallback link (/confirm-email?type=recovery -> here), and
  // finishPasswordResetAction signs the user out after the change so they log
  // back in fresh — matching the 6-digit-code recovery path exactly.
  const [state, action, pending] = useActionState(finishPasswordResetAction, initial);
  const validation = useClientValidation(newPasswordSchema, state);
  const passwordError = validation.errorFor("password");
  const confirmError = validation.errorFor("confirm");
  if (state.ok) {
    return (
      <div className="auth-success-state">
        <span><ShieldCheckIcon /></span>
        <h2>Password updated</h2>
        <p>Your password has been reset. You can now log in with your new password.</p>
        <Link href="/login" className="btn btn-primary auth-submit">Continue to login <ArrowRight size={16} /></Link>
      </div>
    );
  }
  return (
    <form action={action} className="auth-form" noValidate onSubmit={validation.onSubmit} onInput={validation.onInput}>
      <RecoveryProgress step={3} />
      <FormRow label="New password" htmlFor="password" error={passwordError}>
        <PasswordInput id="password" name="password" placeholder="Create a secure password" autoComplete="new-password" error={passwordError} strength />
      </FormRow>
      <FormRow label="Confirm new password" htmlFor="confirm" error={confirmError}>
        <PasswordInput id="confirm" name="confirm" placeholder="Repeat your new password" autoComplete="new-password" error={confirmError} />
      </FormRow>
      <ResetTwoFactorFields state={state} />
      <AuthMessage message={validation.message} />
      <button type="submit" disabled={pending} className="btn btn-primary auth-submit disabled:opacity-70">
        {pending ? <Loader2 size={17} className="animate-spin" /> : <KeyRound size={17} />} Reset password <ArrowRight size={16} className="ml-auto" />
      </button>
    </form>
  );
}

function ShieldCheckIcon() {
  return <BadgeCheck size={25} />;
}

/**
 * A sign-up confirmation that came back `ok` with a message instead of
 * redirecting: the email is confirmed, but the account has no password (see
 * settleSignupConfirmation in lib/actions/auth). The way on is "Forgot
 * password", so that is the button; logging in is only for someone who has
 * already been through it.
 */
function UnprovenConfirmation({ message }: { message: string }) {
  return (
    <div className="auth-success-state">
      <span><ShieldCheckIcon /></span>
      <h2>Email confirmed</h2>
      <p>{message}</p>
      <AuthFlowLink view="forgot-password" href="/forgot-password" className="btn btn-primary auth-submit">
        Choose your password <ArrowRight size={16} />
      </AuthFlowLink>
      <p className="auth-switch-copy">
        Already chose one? <AuthFlowLink view="login" href="/login">Log in</AuthFlowLink>
      </p>
    </div>
  );
}

export function ConfirmEmailForm({ tokenHash, type }: { tokenHash: string; type: string }) {
  const [state, action, pending] = useActionState(confirmEmailAction, initial);
  // Confirmed with the marker of another account in this browser: the email is
  // verified, but confirmEmailAction kept no session and removed the password.
  if (state.ok && state.message) return <UnprovenConfirmation message={state.message} />;
  return (
    <form action={action} className="auth-form">
      <input type="hidden" name="token_hash" value={tokenHash} />
      <input type="hidden" name="type" value={type} />
      <AuthMessage message={state.message} />
      <button type="submit" disabled={pending} className="btn btn-primary auth-submit disabled:opacity-70">
        {pending ? <Loader2 size={17} className="animate-spin" /> : <BadgeCheck size={17} />} Confirm my email
        <ArrowRight size={16} className="ml-auto" />
      </button>
      <p className="auth-switch-copy">
        Wrong account? <AuthFlowLink view="login" href="/login">Log in</AuthFlowLink>
      </p>
    </form>
  );
}
