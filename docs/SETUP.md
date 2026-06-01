# Setup Instructions

## 1. Bridge Server (Windows 11)

### Prerequisites
- Node.js (v18+)
- `gemini` and `codex` CLIs installed and accessible in your PATH.

### Installation
1. Open PowerShell or Command Prompt.
2. Navigate to the `bridge-server` directory.
3. Run `npm install` to install dependencies.

### Configuration
1. Create this folder if needed: `C:\Users\<your-user>\Documents\projects`.
2. Put each project as a subdirectory under that folder.
3. Optional fallback: copy `projects.example.json` to `bridge-server/projects.json` and use manual paths.

### Running
1. Run `npm run build`
2. Run `npm run start` (or `npm run dev` for development).
3. The server will print a 6-digit PIN to the console. Keep this visible to pair your Android app.

## 2. React Native Mobile App

### Prerequisites
- Node.js (v18+).
- Expo Go installed on your Android phone.
- Android device connected to the same local network as the Bridge Server.

### Installation & Running
1. Open PowerShell in the `android-app` directory.
2. Run `npm install`.
3. Run `npm run start`.
4. Scan the QR code in terminal using Expo Go on your Android phone.

### Connecting
1. Once the app opens, enter the local IP address of your Windows 11 machine (e.g., `192.168.1.100`).
2. Enter the 6-digit PIN printed by the Bridge Server.
3. Click "Pair". If successful, you will see detected project folders.
4. Tap `Refresh` on the Projects screen to reload folder changes.
5. Tap a project, select an agent, and start chatting!
