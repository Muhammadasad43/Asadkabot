# Asadkabot

Asadkabot is an all-in-one WhatsApp and AI application. It combines a web chat interface with AI image and text generation, an Asad MD WhatsApp message archiver, and one or more WhatsApp AI agents.

The project is designed to run as a single Docker container on Render or another container platform.

## Features

- **Web AI chat** powered by Groq, Pollinations, Cerebras, and image generation
- **Streaming responses** for text and image generation
- **WhatsApp message archiving** through the Asad MD Baileys bot
- **Twice-daily Pakistan and world news briefings** delivered to your own WhatsApp chat using Gemini with Google Search grounding
- **PostgreSQL-backed WhatsApp sessions and archive storage**
- **Self-chat commands** for viewing, backing up, scheduling, and managing captured messages
- **Linked WhatsApp devices** with per-device scoped access
- **Optional standalone WhatsApp AI agents** for conversational support
- **Health endpoints and keep-alive support**
- **Docker and Render deployment support**

## Project structure

```text
Asadkabot/
├── app.py                 # Flask web application and AI API routes
├── templates/
│   └── index.html         # Web chat interface
├── asad-md/               # Asad MD WhatsApp archiver
│   ├── src/
│   │   ├── index.js       # Login and WhatsApp event entry point
│   │   ├── handlers.js    # Incoming message and deletion handling
│   │   ├── commands.js    # + commands
│   │   ├── store.js       # PostgreSQL message storage
│   │   ├── auth-store.js  # PostgreSQL authentication storage
│   │   ├── backup.js      # Backup archive generation and downloads
│   │   ├── devices.js     # Linked-device management
│   │   └── schedule.js    # Scheduled WhatsApp messages
│   ├── package.json
│   └── README.md
├── whatsapp-bot/
│   └── bot.py             # Optional standalone WhatsApp AI-agent worker
├── Dockerfile             # Combined Python and Node.js container
├── start.sh               # Starts the web app and background bot processes
├── render.yaml            # Render service configuration
├── requirements.txt       # Python dependencies
├── app.py.bak             # Backup copy of the Flask application
└── wipe-everything.sql    # Database cleanup utility
```

## How the components work

### Web AI application

`app.py` provides a Flask web interface and Server-Sent Events routes for streamed responses. The interface supports:

- Groq text models
- Pollinations text models
- The FLUX image generator
- Multiple chat sessions stored in the browser
- Downloading and opening generated images

### Asad MD WhatsApp archiver

The `asad-md` Node.js application connects to WhatsApp through the unofficial Baileys library. It stores authentication and message data in PostgreSQL and can keep a local disk cache for short database outages.

Asad MD is intended for self-chat use. Commands are sent from your own WhatsApp account to your own chat and normally use `+` as the prefix.

Example commands include:

| Command | Description |
|---|---|
| `+ShowNow` | Show the captured message archive |
| `+YesVoice<N>` | Send voice note number `<N>` |
| `+YesView<N>` | Send a saved view-once item |
| `+Schedule <number> "message" [time]` | Schedule a message |
| `+ScheduleList` | List scheduled messages |
| `+Unschedule <number>` | Cancel a scheduled message |
| `+LinkDevice <number>` | Link a scoped secondary device |
| `+LinkedDevices` | List linked devices |
| `+Backup <number\|me>` | Create a temporary backup download |
| `+ChangePrefix <symbol>` | Change the command prefix |
| `+Help` | Display command help |

Use `+ResetPrefix` if a custom command prefix is forgotten.

### WhatsApp AI agents

`whatsapp-bot/bot.py` runs one or more Meta WhatsApp Agent API workers. It maintains short in-memory conversation history and tries multiple AI providers in order.

Send `/new` or `/reset` to start a fresh conversation.

## Requirements

### Docker deployment

- Docker with BuildKit support
- A PostgreSQL database
- At least one WhatsApp account
- API credentials for the providers you intend to use

### Local development

- Python 3.12 or newer
- Node.js 20 or newer
- PostgreSQL
- A WhatsApp account

## Environment variables

### Web AI application

| Variable | Required | Description |
|---|---:|---|
| `POLLINATIONS_API_KEY` | Optional | Pollinations API key |
| `GROQ_API_KEY` | Optional | Groq API key |
| `ASADMD_PUBLIC_URL` | Optional | Public service URL for backup links and keep-alive |
| `RENDER_EXTERNAL_URL` | Optional | Render supplies this automatically |
| `ASADMD_KEEPALIVE` | Optional | Set to `0` to disable the web health keep-alive ping |

Additional Pollinations keys may be loaded as environment variables whose names begin with `POLLINATION`.

### Asad MD

| Variable | Required | Description |
|---|---:|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `ASADMD_PHONE_NUMBER` | First login on headless hosts | WhatsApp number with country code and digits only |
| `ASADMD_PUBLIC_URL` | Recommended | Public HTTPS URL used for backup links |
| `ASADMD_PREFIX` | Optional | Initial self-chat command prefix |
| `ASADMD_BACKUP_TTL_MIN` | Optional | Backup link lifetime in minutes |
| `ASADMD_BACKUP_MAX_DOWNLOADS` | Optional | Maximum downloads allowed per backup link |
| `ASADMD_BACKUP_PORT` | Optional | Internal backup service port; defaults to `10001` |
| `ASADMD_MAX_DEVICES` | Optional | Maximum linked devices; defaults to `3` |
| `ASADMD_DB_FLUSH_SECONDS` | Optional | Database flush interval |
| `ASADMD_ALLOW_SHARE_IN_GROUPS` | Optional | Set to `0` for safe mode |
| `ASADMD_CHATGPT_MODEL` | Optional | Model used by Asad MD chat commands |
| `GEMINI_API` | Optional | Google Gemini API key; enables grounded news briefings at 8 AM and 10 PM Pakistan Standard Time |
| `ASADMD_LOG_LEVEL` | Optional | Set to `debug` for debug logging |
| `ASADMD_VERBOSE` | Optional | Set to `1` to retain verbose event output |

### WhatsApp AI agent worker

| Variable | Required | Description |
|---|---:|---|
| `WA_AGENT_TOKEN` | Optional | WhatsApp agent token |
| `WA_AGENT_TOKEN_2` ... `WA_AGENT_TOKEN_5` | Optional | Additional agent tokens |
| `GROQ_API_KEY` | Optional | Groq provider key |
| `CEREBRAS_API_KEY` | Optional | Cerebras provider key |
| `POLLINATIONS_API_KEY` | Optional | Pollinations fallback provider |
| `GROQ_MODEL` | Optional | Groq model override |
| `CEREBRAS_MODEL` | Optional | Primary Cerebras model |
| `CEREBRAS_MODEL_2` | Optional | Secondary Cerebras model |

## Run with Docker

```bash
docker build -t asadkabot .

docker run --rm -p 10000:10000 \
  -e PORT=10000 \
  -e DATABASE_URL='postgresql://user:password@host/database' \
  -e ASADMD_PHONE_NUMBER='923001234567' \
  -e GEMINI_API='your-gemini-api-key' \
  -e GROQ_API_KEY='your-groq-key' \
  -e POLLINATIONS_API_KEY='your-pollinations-key' \
  asadkabot
```

Open `http://localhost:10000`.

On the first Asad MD login, use the pairing code printed by the container when prompted and link the account from WhatsApp:

**WhatsApp > Settings > Linked Devices > Link a Device > Link with phone number instead**

The session and archive are stored in PostgreSQL. The container also creates a local disk cache under `asad-md/auth-cache/`.

## Deploy to Render

1. Fork or push this repository to GitHub.
2. Create a PostgreSQL database, for example on Neon or Render.
3. Create a Render Web Service using the repository Docker runtime.
4. Set `DATABASE_URL` and the API keys needed by the features you use.
5. Set `ASADMD_PHONE_NUMBER` for first-run headless pairing.
6. Set `ASADMD_PUBLIC_URL` to the service's public HTTPS URL.
7. Deploy and check `/health`.

The included `render.yaml` describes the default web service and environment variables.

Keep the WhatsApp Linked Devices session running from only one deployment. Running multiple copies with the same session can cause repeated reconnects or logouts.

### Daily news on WhatsApp

Set `GEMINI_API` in the service environment to enable a concise Pakistan and world news digest at **8:00 AM and 10:00 PM PKT**. The briefing is sent to the WhatsApp account's own chat, uses Gemini with Google Search grounding, and includes source links. It retries alternate Flash models and rate-limited requests, and records each delivery in PostgreSQL so ordinary restarts do not send the same briefing again. If the bot is offline at a scheduled time, it can send that briefing when it reconnects within six hours.

The digest highlights major current stories; it cannot include literally every news report. Add `GEMINI_API` to the Asad MD environment in Render (the `render.yaml` declares it as a secret input).

## Run locally

### Web application

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

export DATABASE_URL='postgresql://user:password@localhost/asadkabot'
export GROQ_API_KEY='your-groq-key'
export POLLINATIONS_API_KEY='your-pollinations-key'
export ASADMD_PHONE_NUMBER='923001234567'

gunicorn app:app --bind 0.0.0.0:10000 --workers 1 --threads 8
```

Asad MD must also be started separately for local bot development:

```bash
cd asad-md
npm install
npm start
```

Node.js 20 or newer is required.

### Optional WhatsApp AI agent

```bash
python3 -m venv .venv-whatsapp
.venv-whatsapp/bin/pip install requests whagent

export WA_AGENT_TOKEN='your-whatsapp-agent-token'
export GROQ_API_KEY='your-groq-key'
.venv-whatsapp/bin/python whatsapp-bot/bot.py
```

## WhatsApp capture behavior

- Direct one-to-one text and captions are archived
- Voice notes are downloaded and saved
- View-once items are recorded only as labels; their content is not downloaded or archived
- Group, status, broadcast, and self-authored messages are generally excluded unless group saving is explicitly enabled
- Messages deleted for everyone are marked deleted in the archive
- If the bot is offline during a message or deletion, it may not be possible to recover or mark that event

Database and media behavior should be reviewed carefully before deployment because the archive contains private data.

## Keepalive

`app.py` can periodically request `/health` when `ASADMD_PUBLIC_URL` or `RENDER_EXTERNAL_URL` is set. This is intended to reduce sleeping on free hosting plans.

Set `ASADMD_KEEPALIVE=0` to disable it.

## Security and privacy

- Never commit database credentials, WhatsApp session tokens, or AI API keys
- Use environment variables or a secret manager
- Keep PostgreSQL access restricted
- Keep backup links private and set a short TTL
- Use a secondary WhatsApp number if possible
- Baileys is an unofficial WhatsApp library and can carry an account-ban risk
- Retain and delete archived messages according to applicable privacy laws

## Development checks

Check the Asad MD JavaScript sources:

```bash
cd asad-md
npm run check
```

Check the Python application starts:

```bash
python3 -m py_compile app.py whatsapp-bot/bot.py
```

Build the complete container:

```bash
docker build -t asadkabot .
```

## Troubleshooting

### Asad MD exits immediately

- Confirm `DATABASE_URL` is valid and reachable
- Confirm `ASADMD_PHONE_NUMBER` is set on a headless host
- Use digits only, with the country code and no `+`

### The session repeatedly disconnects

- Confirm only one copy of the bot is running for the same WhatsApp session
- Check PostgreSQL availability
- Review the Asad MD logs and set `ASADMD_LOG_LEVEL=debug`

### Backup links are missing

- Set `ASADMD_PUBLIC_URL` to the public HTTPS service URL
- Confirm `/health` is reachable
- Confirm the Flask and Node backup process are running in the same container

### Generated AI responses fail

- Check the relevant provider API key
- Confirm the provider account has available credits
- Review provider-specific model names and model availability

## License

The `asad-md` package metadata declares an MIT license. Review repository licensing and third-party service terms before distributing or operating the project.
