---
schema: 1
name: whatsapp
when_to_use: Draft a WhatsApp message to a saved contact and return a one-tap wa.me link that opens it ready to send.
visibility: public
placement_tier: 2
tos_review: "not-required: builds only WhatsApp's documented click-to-chat link (wa.me); nothing is sent automatically"
secrets: []
requires:
  - "bin:python3|python"
health:
  command: ["{python}", "src/health.py"]
  timeout_s: 30
skill:
  name: whatsapp-reply
  path: skill/skill.md
adapt: dispatch
repo: https://github.com/coderexpert123/pa-integration-whatsapp
ref: 24cc1e2b9dc3763eeb0eae9f4a79e8a267750d6f
---

WhatsApp one-click reply: dictate a message, get a polished draft and a
`wa.me` click-to-chat link that opens the chat ready to send. Nothing is
sent automatically; the contact directory lives in the installed package's
gitignored `data/` and is regenerated with `src/import_google.py`.

Install with `pa integration add whatsapp`. The installed package installs
the `pa-whatsapp` skill stub; read `INTEGRATION.md` inside the package for
the full protocol. Source repository: the pinned `repo` above.
