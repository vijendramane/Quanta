import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { api, type Me } from "../api";
import { Button, TextInput, errorMessage, useTitle } from "../components/ui";
import { GitHubLogo, GoogleLogo } from "../components/icons";
import { useSession } from "../session";

function AuthLayout({ children }: { children: ReactNode }) {
  const { config } = useSession();
  return (
    <div className="auth">
      <aside className="auth-side">
        <a href={config?.website_url || "/"} className="brand" style={{ color: "#fff", padding: 0 }}>
          <img src="/icon.svg" alt="" style={{ filter: "drop-shadow(0 2px 6px rgb(0 0 0 / 25%))" }} /> Quanta
        </a>
        <div>
          <h2>Semantic search that runs inside your users' devices.</h2>
          <ul>
            <li>Search in about a millisecond, even with no internet</li>
            <li>Changes reach every device automatically</li>
            <li>One API for your backend, web app and mobile app</li>
            <li>Your data stays private: queries never leave the device</li>
          </ul>
        </div>
        <p className="small" style={{ opacity: 0.75 }}>Quanta {config?.version ? `v${config.version}` : ""}</p>
      </aside>
      <main className="auth-main">
        <div className="auth-card stack">{children}</div>
      </main>
    </div>
  );
}

function OAuthButtons() {
  const { config } = useSession();
  if (!config?.oauth.google && !config?.oauth.github) return null;
  return (
    <>
      <div className="stack tight">
        {config.oauth.google && (
          <a className="btn block lg oauth-btn" href="/api/auth/oauth/google/start">
            <GoogleLogo /> Continue with Google
          </a>
        )}
        {config.oauth.github && (
          <a className="btn block lg oauth-btn" href="/api/auth/oauth/github/start">
            <GitHubLogo /> Continue with GitHub
          </a>
        )}
      </div>
      <div className="divider">or with email</div>
    </>
  );
}

function useAfterLogin() {
  const nav = useNavigate();
  const [params] = useSearchParams();
  return () => {
    const next = params.get("next");
    nav(next && next.startsWith("/") && !next.startsWith("//") ? next : "/", { replace: true });
  };
}

export function Login() {
  useTitle("Sign in");
  const { me, setMe } = useSession();
  const [params] = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(params.get("error"));
  const done = useAfterLogin();
  if (me) return <Navigate to="/" replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      setMe(await api<Me>("POST", "/api/auth/login", { email, password }));
      done();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <div>
        <h1>Welcome back</h1>
        <p className="muted">Sign in to manage your projects.</p>
      </div>
      <OAuthButtons />
      <form className="stack" onSubmit={submit} noValidate>
        <TextInput label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextInput
          label={
            <span className="row between">
              Password <Link to="/forgot-password" className="small">Forgot password?</Link>
            </span>
          }
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {err && <div className="alert bad" role="alert">{err}</div>}
        <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={!email || !password}>
          Sign in
        </Button>
      </form>
      <p className="small muted" style={{ textAlign: "center" }}>
        New to Quanta? <Link to="/signup">Create an account</Link>
      </p>
    </AuthLayout>
  );
}

export function Signup() {
  useTitle("Create account");
  const { me, setMe, config } = useSession();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const done = useAfterLogin();
  if (me) return <Navigate to="/" replace />;
  const min = config?.password_min_length ?? 10;

  if (config && !config.signup_enabled) {
    return (
      <AuthLayout>
        <h1>Sign-ups are closed</h1>
        <p className="muted">This Quanta server isn't accepting new accounts. Ask its administrator for an invitation.</p>
        <Link to="/login" className="btn block">Back to sign in</Link>
      </AuthLayout>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (password.length < min) {
      setErr(`Use at least ${min} characters for your password.`);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      setMe(await api<Me>("POST", "/api/auth/signup", { name, email, password }));
      done();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  };

  const legal = config?.website_url?.replace(/\/+$/, "");
  return (
    <AuthLayout>
      <div>
        <h1>Create your account</h1>
        <p className="muted">Free during the beta. No credit card needed.</p>
      </div>
      <OAuthButtons />
      <form className="stack" onSubmit={submit} noValidate>
        <TextInput label="Your name" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
        <TextInput label="Work email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextInput
          label="Password"
          type="password"
          autoComplete="new-password"
          required
          minLength={min}
          hint={<PasswordHint password={password} min={min} />}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <label className="check small">
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
          <span className="muted">
            I agree to the{" "}
            {legal ? <a href={`${legal}/terms.html`} target="_blank" rel="noreferrer">Terms</a> : "Terms"} and{" "}
            {legal ? <a href={`${legal}/privacy.html`} target="_blank" rel="noreferrer">Privacy Policy</a> : "Privacy Policy"}.
          </span>
        </label>
        {err && <div className="alert bad" role="alert">{err}</div>}
        <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={!email || !password || !agree}>
          Create account
        </Button>
      </form>
      <p className="small muted" style={{ textAlign: "center" }}>
        Already have an account? <Link to="/login">Sign in</Link>
      </p>
    </AuthLayout>
  );
}

function PasswordHint({ password, min }: { password: string; min: number }) {
  if (!password) return <>At least {min} characters. A short sentence works well.</>;
  const strong = password.length >= Math.max(min, 14) && /[a-z]/i.test(password) && /[^a-z]/i.test(password);
  const ok = password.length >= min;
  return (
    <span style={{ color: ok ? (strong ? "var(--good)" : "var(--ink-2)") : "var(--warn)" }}>
      {!ok ? `${min - password.length} more characters` : strong ? "Strong password" : "Good. Longer is even better."}
    </span>
  );
}

export function ForgotPassword() {
  useTitle("Reset password");
  const { config } = useSession();
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <AuthLayout>
      <div>
        <h1>Reset your password</h1>
        <p className="muted">We'll email you a link to choose a new one.</p>
      </div>
      {sent ? (
        <div className="alert good">
          If an account exists for <b>{email}</b>, a reset link is on its way. It works for one hour.
          {config && !config.email_delivery && " (This server writes emails to its log: ask the administrator.)"}
        </div>
      ) : (
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setErr(null);
            try {
              await api("POST", "/api/auth/forgot-password", { email });
              setSent(true);
            } catch (e) {
              setErr(errorMessage(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <TextInput label="Email" type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          {err && <div className="alert bad">{err}</div>}
          <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={!email}>Send reset link</Button>
        </form>
      )}
      <p className="small muted" style={{ textAlign: "center" }}><Link to="/login">Back to sign in</Link></p>
    </AuthLayout>
  );
}

export function ResetPassword() {
  useTitle("Choose a new password");
  const { config } = useSession();
  const [params] = useSearchParams();
  const token = params.get("token") ?? "";
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [err, setErr] = useState<string | null>(token ? null : "This link is incomplete. Request a new one.");
  const min = config?.password_min_length ?? 10;
  return (
    <AuthLayout>
      <h1>Choose a new password</h1>
      {done ? (
        <>
          <div className="alert good">Your password was changed and you were signed out everywhere.</div>
          <Link to="/login" className="btn primary block lg">Sign in</Link>
        </>
      ) : (
        <form
          className="stack"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setErr(null);
            try {
              await api("POST", "/api/auth/reset-password", { token, password });
              setDone(true);
            } catch (e) {
              setErr(errorMessage(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          <TextInput
            label="New password"
            type="password"
            autoComplete="new-password"
            required
            hint={<PasswordHint password={password} min={min} />}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {err && <div className="alert bad">{err} <Link to="/forgot-password">Request a new link</Link></div>}
          <Button type="submit" variant="primary" size="lg" block loading={busy} disabled={!token || password.length < min}>
            Save password
          </Button>
        </form>
      )}
    </AuthLayout>
  );
}

export function VerifyEmail() {
  useTitle("Verify email");
  const [params] = useSearchParams();
  const { refresh } = useSession();
  const token = params.get("token") ?? "";
  const [state, setState] = useState<"working" | "ok" | "error">("working");
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!token) {
      setState("error");
      setErr("This link is incomplete.");
      return;
    }
    api("POST", "/api/auth/verify-email", { token })
      .then(() => {
        setState("ok");
        refresh().catch(() => {});
      })
      .catch((e) => {
        setState("error");
        setErr(errorMessage(e));
      });
  }, [token, refresh]);
  return (
    <AuthLayout>
      <h1>Email verification</h1>
      {state === "working" && <p className="muted">Checking your link…</p>}
      {state === "ok" && (
        <>
          <div className="alert good">Your email address is verified. You can create projects now.</div>
          <Link to="/" className="btn primary block lg">Go to the console</Link>
        </>
      )}
      {state === "error" && (
        <>
          <div className="alert bad">{err}</div>
          <p className="muted small">Links work once and expire after 48 hours. Sign in and use “Resend email” to get a new one.</p>
          <Link to="/" className="btn block">Go to the console</Link>
        </>
      )}
    </AuthLayout>
  );
}
