//! Transactional email (verification, password reset) over SMTP, or to the log when no
//! provider is configured.

use crate::config::{EmailConfig, EmailMode};
use lettre::message::{Mailbox, MultiPart};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};
use parking_lot::Mutex;
use std::sync::Arc;

pub struct Mailer {
    from: Mailbox,
    transport: Option<AsyncSmtpTransport<Tokio1Executor>>,
    /// Messages sent in log mode, kept for tests and the development console.
    pub outbox: Arc<Mutex<Vec<SentMail>>>,
}

#[derive(Clone, Debug)]
pub struct SentMail {
    pub to: String,
    pub subject: String,
    pub text: String,
}

impl Mailer {
    pub fn new(cfg: &EmailConfig) -> Result<Mailer, String> {
        let from: Mailbox = cfg
            .from
            .parse()
            .map_err(|e| format!("email.from {:?} is not a valid address: {e}", cfg.from))?;
        let transport = match cfg.mode {
            EmailMode::Log => None,
            EmailMode::Smtp => {
                let url = cfg.smtp_url.as_deref().unwrap_or_default();
                Some(
                    AsyncSmtpTransport::<Tokio1Executor>::from_url(url)
                        .map_err(|e| format!("email.smtp_url is invalid: {e}"))?
                        .build(),
                )
            }
        };
        Ok(Mailer {
            from,
            transport,
            outbox: Arc::new(Mutex::new(Vec::new())),
        })
    }

    /// Send a message with a call-to-action link. Errors are logged, not returned: the
    /// caller's response must not reveal whether an address exists.
    pub async fn send_action(
        &self,
        to: &str,
        subject: &str,
        intro: &str,
        action: &str,
        link: &str,
    ) {
        let text = format!(
            "{intro}\n\n{action}:\n{link}\n\nIf you did not request this, you can ignore this email.\n\n— Quanta"
        );
        let html = format!(
            r#"<!doctype html><html><body style="margin:0;background:#f5f6fb;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1d2033">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" style="max-width:520px;background:#fff;border-radius:14px;padding:36px;border:1px solid #e6e8f2">
<tr><td style="font-size:20px;font-weight:700;color:#4f46e5;padding-bottom:20px">Quanta</td></tr>
<tr><td style="font-size:16px;line-height:1.6;padding-bottom:28px">{intro}</td></tr>
<tr><td><a href="{link}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:9px">{action}</a></td></tr>
<tr><td style="font-size:13px;color:#6b7085;padding-top:28px;line-height:1.6">Or paste this link into your browser:<br><span style="word-break:break-all">{link}</span><br><br>If you did not request this, you can ignore this email.</td></tr>
</table></td></tr></table></body></html>"#,
            intro = html_escape(intro),
            action = html_escape(action),
            link = html_escape(link),
        );
        self.outbox.lock().push(SentMail {
            to: to.to_string(),
            subject: subject.to_string(),
            text: text.clone(),
        });
        let Some(transport) = &self.transport else {
            tracing::info!(
                to,
                subject,
                link,
                "email (log mode; configure email.smtp_url to send)"
            );
            return;
        };
        let to_box: Mailbox = match to.parse() {
            Ok(m) => m,
            Err(e) => {
                tracing::warn!(to, "cannot email invalid address: {e}");
                return;
            }
        };
        let msg = Message::builder()
            .from(self.from.clone())
            .to(to_box)
            .subject(subject)
            .multipart(MultiPart::alternative_plain_html(text, html));
        match msg {
            Ok(m) => {
                if let Err(e) = transport.send(m).await {
                    tracing::error!(to, subject, "email delivery failed: {e}");
                }
            }
            Err(e) => tracing::error!("cannot build email: {e}"),
        }
    }
}

pub fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
