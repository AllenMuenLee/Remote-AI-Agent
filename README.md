# Agent Bridge MVP

This project allows an Android phone to connect to a Windows 11 laptop, browse allowed project folders, and chat with local CLI agents (`gemini` and `codex`).

## Directory Structure
- `/bridge-server`: Node.js server that acts as the bridge.
- `/android-app`: React Native (Expo) mobile app.
- `/docs`: Documentation.

## Setup Instructions

### Bridge Server
1. Navigate to `/bridge-server`.
2. Put your project folders under `C:\Users\<your-user>\Documents\projects` (or `...\Documents\Projects`).
3. Optional fallback: copy `projects.example.json` to `projects.json` in `/bridge-server` if you want manual paths instead.
4. Run `npm install`.
5. Run `npm run dev` (or `npm run start`) to start the server.

### React Native Mobile App
1. Navigate to `/android-app`.
2. Run `npm install`.
3. Run `npm run start`.
4. Install Expo Go on your Android phone, scan the QR code, and open the app.
5. Connect using the IP of the Windows machine and the PIN printed in the Bridge Server console.
6. Use the `Refresh` button on the Projects screen to reload directories from `Documents\projects`.
