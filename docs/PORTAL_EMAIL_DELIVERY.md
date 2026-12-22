# Portal email delivery

The portal sends notification, broadcast, SOW end-date, and account-setup messages
through the n8n workflow exported as `Romega Portal — Notification and Account Setup Email.json`.
`N8N_NOTIFICATION_EMAIL_URL` selects that webhook for notifications, broadcasts,
and SOW alerts; if unset, those calls use `N8N_ACCOUNT_SETUP_URL`. Account setup
uses `N8N_ACCOUNT_SETUP_URL` directly. Time-correction messages use the separate
HTML workflow exported as `Romega Portal — HTML Email.json` through
`N8N_HTML_EMAIL_URL`, with no fallback to the plain sender.

The exports build MIME messages with `From: Romega Solutions
<notifications@romega-solutions.com>`, add `[Romega Portal]` to subjects that
do not already have it, and set no Reply-To header. They use the existing
`n8n info gmail` Gmail OAuth credential reference to send through the Gmail
API. The address is intended as a send-as alias of the info@ mailbox, not a
separate credential. The credential IDs in these repository exports are
placeholders; map them to the intended credential when importing. These files
are inactive snapshots and do not establish the state of a live workflow or mailbox.

The portal supplies recipient, subject, plain-text body, HTML, and optional
comma-separated CC. The generic workflow uses the supplied HTML when present
and otherwise renders the text as readable HTML. The HTML workflow requires
HTML and preserves the supplied plain-text alternative and CC. The portal
notification renderer (also used by SOW end-date alerts), the
built-in account-setup template, and the time-correction template supply
do-not-reply wording. The n8n workflows do not append a footer. Manually
initiated admin broadcasts are outside this template cleanup and retain their
current content, which has no do-not-reply footer.

The exported webhook nodes specify no authentication. The workflow owner
should review access controls and external reachability before import or
publication; these snapshots cannot establish how live endpoints are protected.

Account-setup defaults may be overridden by a saved `email_templates` row and
by edits in the send dialog. Changing the built-in template does not update
existing database rows. Review any saved account-setup copy separately before
relying on the new wording in delivered messages.

Applicant confirmations use HR through Resend and are outside these workflows.
