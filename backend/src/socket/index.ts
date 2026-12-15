import { Server } from "socket.io";
import { Server as HttpServer } from "http";
import { createAdapter } from "@socket.io/redis-adapter";
import registerRoomSocket from "./room.socket";
import { socketAuthMiddleware } from "./middleware";
import { redisSet, redisGet, redisDeleteKey } from "../utils/redis";
import { createRedisPubSub } from "../config/redis";
import { Role, SessionStatus, UserType } from "../utils/enums";
import questionSocket from "./question.socket";
import answerSocket from "./answer.socket";
import { getActiveRoomUser, getRoomMembers, setMemberPresence, resetRoomMembersPresence } from "../services/room.service";
import { getCurrentQuestion } from "../services/question.service";

export let io: Server;

const OFFLINE_GRACE_MS = 20000;
const pendingOffline = new Map<string, NodeJS.Timeout>();

export const initializeSocket = async (server: HttpServer) => {
	io = new Server(server, {
		cors: {
			origin: process.env.FRONTEND_URL,
			credentials: true,
		},
	});

	// Pub/sub adapter lets io.to(...).emit(...) reach sockets connected to
	// other Node instances, not just this process - required to run more
	// than one server instance behind a load balancer.
	const { pubClient, subClient } = await createRedisPubSub();
	io.adapter(createAdapter(pubClient, subClient));

	io.use(socketAuthMiddleware);

	resetRoomMembersPresence().catch((err) => console.error("Failed to reset room member presence:", err));

	io.on("connection", async (socket) => {
		try {
			console.log(`Socket Connected: ${socket.id}`);

			const user = socket.data?.user;

			if (!user) {
				console.error("Invalid socket user, disconnecting:", socket.id);
				socket.disconnect(true);
				return;
			}

			if (user.type === UserType.Guest) {
				redisSet(`guest:${user.sessionId}`, socket.id)
			} else {
				redisSet(`user:${user._id}`, socket.id);
			}

			// register events
			registerRoomSocket(socket);
			questionSocket(socket);
			answerSocket(socket);

			const presenceKey = `${user.type}:${user._id}`;

			const pendingTimer = pendingOffline.get(presenceKey);
			if (pendingTimer) {
				clearTimeout(pendingTimer);
				pendingOffline.delete(presenceKey);
			}

			const activeRoom = await getActiveRoomUser(user._id, user.type)

			if (activeRoom) {
				socket.join(activeRoom.roomId.toString());
				if (activeRoom.role === Role.Admin) socket.join(`${activeRoom.roomId.toString()}:admin`);
				socket.data.activeRoomId = activeRoom.roomId.toString();

				await setMemberPresence(activeRoom.roomId, user._id, true);

				const members = await getRoomMembers(activeRoom.roomId)

				io.to(activeRoom.roomId.toString()).emit("player:list:update", members);

				if (activeRoom.status === SessionStatus.Running) {
					socket.emit("quiz:started", { message: "Quiz started successfully", roomId: activeRoom.roomId.toString() });

					const currentQuestion = await getCurrentQuestion(activeRoom.currentQuestionId, activeRoom.roomId);

					if (currentQuestion) {
						socket.emit("question:show", { message: "Current question", question: currentQuestion });
					}
				}
			}

			// 🧠 socket-level error handler
			socket.on("error", (err) => {
				console.error(`Socket error (${socket.id}):`, err);
			});

			// disconnect cleanup
			socket.on("disconnect", async (reason) => {
				console.log(`Socket Disconnected: ${socket.id}, reason: ${reason}`);

				const connectionKey = user.type === UserType.Guest ? `guest:${user.sessionId}` : `user:${user._id}`;

				// A newer connection (e.g. after a refresh) has taken over this identity -
				// leave its key and presence alone.
				const currentSocketId = await redisGet(connectionKey);
				if (currentSocketId && currentSocketId !== socket.id) return;

				await redisDeleteKey(connectionKey);

				const roomId = socket.data.activeRoomId;

				if (roomId) {
					const timer = setTimeout(async () => {
						pendingOffline.delete(presenceKey);
						try {
							await setMemberPresence(roomId, user._id, false);
							const members = await getRoomMembers(roomId);
							io.to(roomId).emit("player:list:update", members);
						} catch (err) {
							console.error("Failed to mark member offline:", err);
						}
					}, OFFLINE_GRACE_MS);

					pendingOffline.set(presenceKey, timer);
				}
			});
		} catch (err) {
			console.error("Connection handler error:", err);
			socket.disconnect(true);
		}
	});
};