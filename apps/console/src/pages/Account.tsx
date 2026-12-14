import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, date, type Me } from "../api";
import { Button, ConfirmDialog, TextInput, errorMessage, useTitle, useToast } from "../components/ui";
import { VerifyBanner } from "../components/VerifyBanner";
import { useSession } from "../session";

export function Account() {
  useTitle("Account");
  const { me, setMe, config } = useSession();
  const toast = useToast();
  const nav = useNavigate();
  const [name, setName] = useState(me?.user.name ?? "");
  const [savingName, setSavingName] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [savingPw, setSavingPw] = useState(false);
  const [pwErr, setPwErr] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  if (!me) return null;
  const u = me.user;
  const min = config?.password_min_length ?? 10;

  return (
    <>
      <VerifyBanner />
      <div className="page-head">
        <div>
          <h1>Account</h1>
          <p>{u.email} · member since {date(u.created_at)}</p>
        </div>
      </div>
      <div className="stack" style={{ maxWidth: 720 }}>
        <form
          className="card"
          onSubmit={async (e) => {
            e.preventDefault();
            setSavingName(true);
            try {
              const m = await api<Me>("PATCH", "/api/auth/profile", { name: name.trim() });
              if (m?.user) setMe(m);
              else setMe({ ...me, user: { ...u, name: name.trim() } });
              toast("Profile saved");
            } catch (e) {
              toast(errorMessage(e), "bad");
            } finally {
              setSavingName(false);
            }
          }}
        >
          <div className="card-head"><h2>Profile</h2></div>
          <div className="card-body stack">
            <TextInput label="Name" value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />
            <TextInput label="Email" value={u.email} disabled hint={u.email_verified ? "Verified" : "Not verified yet"} />
          </div>
          <div className="card-foot row end">
            <Button type="submit" variant="primary" loading={savingName} disabled={name.trim() === u.name}>Save</Button>
          </div>
        </form>

        <form
          className="card"
          onSubmit={async (e) => {
            e.preventDefault();
            setPwErr(null);
            if (next.length < min) {
              setPwErr(`Use at least ${min} characters.`);
              return;
            }
            setSavingPw(true);
            try {
              await api("POST", "/api/auth/change-password", u.has_password ? { current_password: current, new_password: next } : { new_password: next });
              setCurrent("");
              setNext("");
              setMe({ ...me, user: { ...u, has_password: true } });
              toast("Password saved. Other devices were signed out.");
            } catch (e) {
              setPwErr(errorMessage(e));
            } finally {
              setSavingPw(false);
            }
          }}
        >
          <div className="card-head"><h2>{u.has_password ? "Change password" : "Set a password"}</h2></div>
          <div className="card-body stack">
            {!u.has_password && <p className="small muted">You sign in with Google or GitHub. Add a password to also sign in with your email.</p>}
            {u.has_password && <TextInput label="Current password" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />}
            <TextInput label="New password" type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} hint={`At least ${min} characters.`} />
            {pwErr && <div className="alert bad">{pwErr}</div>}
          </div>
          <div className="card-foot row end">
            <Button type="submit" variant="primary" loading={savingPw} disabled={!next || (u.has_password && !current)}>Save password</Button>
          </div>
        </form>

        <div className="card">
          <div className="card-head"><h2>Sessions</h2></div>
          <div className="card-body row between wrap">
            <p className="small muted grow">Signed in on a shared or lost computer? Sign out everywhere, including here.</p>
            <Button
              loading={signingOut}
              onClick={async () => {
                setSigningOut(true);
                try {
                  await api("POST", "/api/auth/logout-everywhere");
                } finally {
                  setMe(null);
                  nav("/login");
                }
              }}
            >
              Sign out everywhere
            </Button>
          </div>
        </div>

        <div className="card" style={{ borderColor: "color-mix(in srgb, var(--bad) 35%, var(--line))" }}>
          <div className="card-head"><h2>Delete account</h2></div>
          <div className="card-body row between wrap">
            <p className="small muted grow">Deletes your account and every project you own, with all their data.</p>
            <Button variant="danger" onClick={() => setDeleting(true)}>Delete account</Button>
          </div>
        </div>
      </div>
      {deleting && (
        <ConfirmDialog
          title="Delete your account?"
          body="Your projects, collections, records and keys are deleted permanently."
          confirmWord={u.email}
          actionLabel="Delete my account"
          onClose={() => setDeleting(false)}
          onConfirm={async () => {
            await api("POST", "/api/auth/delete-account", { confirm_email: u.email });
            setMe(null);
            nav("/signup");
          }}
        />
      )}
    </>
  );
}
