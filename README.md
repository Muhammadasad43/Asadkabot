# Asadkabot

Asadkabot is an all-in-one WhatsApp and AI application. It combines a web chat interface with AI image and text generation, an Asad MD WhatsApp message archiver, and one or more WhatsApp AI agents.

The project is designed to run as a single Docker container on Render or another container platform.

## Features

- **Web AI chat** powered by Groq and Pollinations, with automatic fallback when a provider fails
- **Streaming responses** for text and image generation
- **Photo upload (+ button)**: ask about a picture (OCR/describe), edit it, or create a new image from its idea
- **WhatsApp message archiving** through the Asad MD Baileys bot
- **Twice-daily Pakistan and world news briefings** delivered to your own WhatsApp chat from free RSS feeds (Dawn, Express Tribune, Geo, BBC, Al Jazeera, Google News), optionally summarised by a free AI model (Groq/Cerebras/Pollinations)
- **PostgreSQL-backed WhatsApp sessions and archive storage**
- **Auto-reply** in your own typing style and a smarter `+ChatGPT` (images, OCR, chat summaries)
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
│   │   ├── news.js        # RSS news briefings
│   │   ├── chatgpt.js     # +ChatGPT (text, images, OCR, summary)
│   │   ├── autoreply.js   # +Autoreply
│   │   ├── recent.js      # In-memory recent chat buffer
│   │   └── schedule.js    # Scheduled WhatsApp messages
│   ├── package.json
│   └── README.md
├── whatsapp-bot/
│   └── bot.py             # Optional standalone WhatsApp AI-agent worker
├── Dockerfile             # Combined Python and Node.js container
├── start.sh               # Starts the web app and background bot processes
├── render.yaml            # Render service configuration
├── requirements.txt       # Python dependencies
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
- A **+** button next to the message box (gallery or camera, also paste and drag-and-drop, up to 4 photos) with three modes:
  - **Ask about it**: describe the picture, read its text, answer questions
  - **Edit it**: change the picture as you describe (also via "Edit this image" under any result)
  - **New from idea**: the AI studies the picture and generates a new one

The browser never sees the Pollinations key: every image is made on the server and served from a temporary `/img/<token>` link (kept in RAM for about 3 hours; the chat keeps a smaller saved copy). The server builds the system prompt itself, limits requests per IP, and falls back to Pollinations if Groq fails.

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
| `+Convo <GroupID> "message" <delay>` | Send repeated messages with a delay |
| `+ChatGPT <question>` | Ask AI; also `generate image of …`, reply to a message, photo OCR, `summary [N\|Nh\|Nd]` |
| `+Autoreply ib\|gc on\|off` | AI replies in your style (`status`, `here on/off`, `gc on all`) |
| `+NewsNow` / `+NewsTime` | Send news now / change news schedule |
| `+SaveAllGroupChats` / `+SaveOnlyNeededChats` | Choose which group messages are recorded |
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
| `ASADAI_ACCESS_CODE` | Optional | If set, the web chat asks for this code (keeps strangers from using your API keys) |
| `ASADAI_IMAGE_MODEL` | Optional | Image model, default `flux` |
| `ASADAI_EDIT_MODEL` | Optional | Edit models tried in order, default `kontext,klein` |
| `ASADAI_RATE_CHAT` | Optional | Chat messages per minute per IP, default `30` |
| `ASADAI_RATE_IMAGE` | Optional | Image jobs per 10 minutes per IP, default `10` |

Additional Pollinations keys may be loaded as environment variables whose names begin with `POLLINATION`; they are tried in turn when one is rate-limited or out of credit.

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
| `GROQ_API_KEY` / `CEREBRAS_API_KEY` | Optional | Free AI summary for news, ChatGPT and Autoreply (news works without any key) |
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

News is collected from RSS feeds at **8:00 AM and 10:00 PM PKT** and sent to your own chat. No paid key is needed; with a Groq/Cerebras key (or Pollinations) the headlines are summarised. Use `+NewsNow` to send it immediately and `+NewsTime` to change the schedule. Each delivery is recorded in PostgreSQL so restarts do not repeat it.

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
