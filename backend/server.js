import express from "express";
import { createServer } from "http";
import { Server } from "socket.io";
import cors from "cors";
import "dotenv/config";
import {
  addUserToRoom,
  removeUserFromRoom,
  getRoomData,
  updateRoomVideo,
  updateRoomPlayback,
  getOrCreateRoom,
  getExpectedRoomTime,
  getPublicRoomsData,
} from "./rooms.js";
import { fetchSearchResults, initYt } from "./youtube.js";

const app = express();
const PORT = process.env.PORT || 5000;
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

app.use(
  cors({
    origin: FRONTEND_URL,
    credentials: true,
  }),
);

app.use(express.json());

app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

// youtube.js

app.get("/api/search", async (req, res) => {
  const { q } = req.query;
  const results = await fetchSearchResults(q);
  res.status(200).json({ status: "ok", results });
});

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: FRONTEND_URL,
    methods: ["GET", "POST"],
    credentials: true,
  },
  pingInterval: 10000, // ping after every 10 second
  // pingTimeout: 5000, // disconnects the user after 5 seconds
});

io.on("connection", (socket) => {
  let currentRoomId = null;
  let currentUsername = null;
  let currentClientId = null;

  socket.on("ping", ({ t1 }) => {
    const t2 = Date.now();

    // Process request here if needed

    const t3 = Date.now();

    socket.emit("pong", {
      t1,
      t2,
      t3,
    });
  });

  socket.on("join-room", ({ roomId, username, clientId }) => {
    currentRoomId = roomId;
    currentUsername = username;
    currentClientId = clientId;
    socket.join(roomId);
    const roomBeforeJoin = getOrCreateRoom(roomId);
    const isNewUser = !roomBeforeJoin.users.has(clientId);
    const { room } = addUserToRoom(roomId, socket.id, username, clientId);
    if (isNewUser) {
      io.to(roomId).emit("chat-message", {
        sender: "System",
        text: `${username} joined the room.`,
      });
    }
    io.to(roomId).emit("room-update", getRoomData(room));
    const data = getPublicRoomsData();
    io.emit("public-rooms-data", data);
  });

  socket.on("send-message", ({ text }) => {
    if (!currentRoomId || !currentUsername) return;
    io.to(currentRoomId).emit("chat-message", {
      sender: currentUsername,
      text,
    });
  });

  socket.on("change-video", ({ videoId, videoThumbnail, videoTitle }) => {
    if (!currentRoomId) return;
    const room = getOrCreateRoom(currentRoomId);
    const activeUser = room.users.get(currentClientId);
    if (
      activeUser &&
      (activeUser.isAdmin || room.playbackControl === "everyone")
    ) {
      updateRoomVideo(currentRoomId, videoId, videoThumbnail, videoTitle);
      io.to(currentRoomId).emit("room-update", getRoomData(room));
      io.to(currentRoomId).emit("chat-message", {
        sender: "System",
        text: `${currentUsername} changed the video.`,
      });
      const data = getPublicRoomsData();
      io.emit("public-rooms-data", data);
    }
  });

  socket.on("playback-control", ({ isPlaying, currentTime }) => {
    if (!currentRoomId) return;
    let room = getOrCreateRoom(currentRoomId);
    const activeUser = room.users.get(currentClientId);
    if (activeUser && activeUser.isAdmin) {
      room = updateRoomPlayback(currentRoomId, isPlaying, currentTime);
      socket.to(currentRoomId).emit("playback-sync", {
        isPlaying: room.isPlaying,
        currentTime: room.currentTime,
        serverTime: room.serverTime,
      });
      io.to(currentRoomId).emit("room-update", getRoomData(room));
      const data = getPublicRoomsData();
      io.emit("public-rooms-data", data);
    }
  });

  socket.on("change-playback-author", ({ playbackControl }) => {
    const room = getOrCreateRoom(currentRoomId);
    const activeUser = room.users.get(currentClientId);
    if (activeUser && activeUser.isAdmin) {
      if (room.playbackControl === playbackControl) return;
      room.playbackControl = playbackControl;
      io.to(currentRoomId).emit("playback-control-change", {
        playbackControl: room.playbackControl,
      });
      io.to(currentRoomId).emit("chat-message", {
        sender: "System",
        text: `${currentUsername} changed the playback control.`,
      });
    }
  });

  socket.on("change-visibility", ({ visibility }) => {
    const room = getOrCreateRoom(currentRoomId);
    const activeUser = room.users.get(currentClientId);
    if (activeUser && activeUser.isAdmin) {
      if (room.visibility === visibility) return;
      room.visibility = visibility;
      io.to(currentRoomId).emit("visibility-changed", {
        visibility: room.visibility,
      });
      io.to(currentRoomId).emit("chat-message", {
        sender: "System",
        text: `${currentUsername} changed the visibilty to ${visibility}.`,
      });
      const data = getPublicRoomsData();
      io.emit("public-rooms-data", data);
    }
  });

  socket.on("get-public-rooms-data", () => {
    const data = getPublicRoomsData();
    io.emit("public-rooms-data", data);
  });

  socket.on("report-status", ({ videoId, isPlaying, currentTime }) => {
    if (!currentRoomId) return;
    const room = getOrCreateRoom(currentRoomId);
    const activeUser = room.users.get(currentClientId);
    if (activeUser) {
      const idMatch = videoId === room.currentVideoId;
      const playMatch = isPlaying === room.isPlaying;
      const expectedTime = getExpectedRoomTime(room);
      const drift = expectedTime - currentTime;
      const timeMatch = Math.abs(drift) <= 0.5;
      const isSynced =
        idMatch && (room.isPlaying ? playMatch && timeMatch : true);
      activeUser.status = {
        currentTime,
        drift,
        isSynced,
        lastReport: Date.now(),
      };
      if (Math.abs(drift) > 0.5) {
        socket.emit("playback-sync", {
          currentTime: room.currentTime,
          serverTime: room.serverTime,
          isPlaying: room.isPlaying,
          currentVideoId: room.currentVideoId,
        });
      }
      socket.emit("user-status-update", {
        clientId: currentClientId,
        drift,
        isSynced,
      });
    }
  });

  socket.on("sync-request", () => {
    if (!currentRoomId) return;
    const room = getOrCreateRoom(currentRoomId);
    socket.emit("playback-sync", {
      currentTime: room.currentTime,
      serverTime: room.serverTime,
      isPlaying: room.isPlaying,
      currentVideoId: room.currentVideoId,
    });
  });

  socket.on("disconnect", () => {
    if (!currentRoomId) return;
    const result = removeUserFromRoom(currentRoomId, currentClientId);
    console.log(
      `User ${currentUsername} disconnected from room ${currentRoomId}`,
    );
    if (result) {
      const { room } = result;
      io.to(currentRoomId).emit("room-update", getRoomData(room));
      io.to(currentRoomId).emit("chat-message", {
        sender: "System",
        text: `${currentUsername} left the room.`,
      });
      const data = getPublicRoomsData();
      io.emit("public-rooms-data", data);
    }
  });
});

const startServer = async () => {
  try {
    await initYt();
    httpServer.listen(PORT, () => {
      console.log(`Server listening on port ${PORT}`);
    });
  } catch (error) {
    console.error("Error starting server:", error);
  }
};

await startServer();