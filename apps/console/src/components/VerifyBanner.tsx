import { useState } from "react";
import { api } from "../api";
import { useSession } from "../session";
import { Button, errorMessage, useToast } from "./ui";

export function VerifyBanner() {
  const { me, config } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!me || me.user.email_verified || !config?.require_email_verification) return null;
  return (
    <div className="alert warn" style={{ marginBottom: 20, alignItems: "center" }}>
      <div className="grow">
        <b>Confirm your email address.</b> We sent a link to {me.user.email}. You can create projects once it's confirmed.
      </div>
      <Button
        size="sm"
        loading={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await api("POST", "/api/auth/resend-verification");
            toast("Verification email sent");
          } catch (e) {
            toast(errorMessage(e), "bad");
          } finally {
            setBusy(false);
          }
        }}
      >
        Resend email
      </Button>
    </div>
  );
}
