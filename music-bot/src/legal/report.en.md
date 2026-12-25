# Report content

Version 1.0 · 25 December 2026

Use this page to report a song, upload, playlist, photo or account. Rights holders and users can both use it. You do not need an account. You can also write to {{CONTACT}}.

## What you can report

- A song or upload that breaks your copyright or your client's.
- Illegal, violent, sexual or offensive content.
- Your private information shown without permission.
- Someone pretending to be you or another person.
- Anything else that breaks our [Terms of use](terms).

## What we do

- We read every report and keep a record of it.
- If the report is right, we remove or hide the content within **{{TAKEDOWN_DAYS}} days**.
- We may ask you for more information. If we cannot check a report, we may not act on it.
- We may tell the person who posted the content what was reported. We do not give them your contact details unless the law requires it.
- An account that keeps breaking the rules may be closed.
- If your content was removed by mistake, write to us and we will look again.

Reports must be true. A false report can have legal results for the person who sends it.

We use what you write here only to handle the report. See the [Privacy policy](privacy).

<!-- form -->

## Form fields

| Field | Name | Required | Limit |
|---|---|---|---|
| What is wrong: copyright, illegal or offensive, private information, impersonation, other | `kind` | yes | one of `copyright`, `offensive`, `private`, `impersonation`, `other` |
| What it is: song, upload, playlist, photo, account, other | `type` | yes | one of `song`, `upload`, `playlist`, `photo`, `account`, `other` |
| Link, or song name and artist, or username | `target` | yes | 500 characters |
| Explain the problem | `details` | yes | 4000 characters |
| Your name | `name` | for copyright | 120 characters |
| Email or Telegram for our answer | `contact` | for copyright | 200 characters |
| "I own the rights, or I am allowed to act for the owner, and what I wrote is true" | `confirm` | for copyright | checkbox |
| Hidden anti-spam field, must stay empty | `website` | no | |
