const { EventEmitter } = require("events");

let mongoose, Account, Game, models, endGame, socketRoutes, handleUpdatedRemakeGame;
const originalIo = global.io;

beforeAll(() => {
  jest.resetModules();
  jest.useFakeTimers();
  // Production stores Node interval IDs through Timeout's primitive conversion.
  const scheduleInterval = global.setInterval.getMockImplementation();
  global.setInterval.mockImplementation((...args) => {
    const id = scheduleInterval(...args);
    return { [Symbol.toPrimitive]: () => id };
  });
  const redis = require("redis");
  jest.spyOn(redis, "createClient").mockReturnValue({
    on: jest.fn(),
    get: jest.fn((key, callback) => callback(null, "null")),
    set: jest.fn(),
  });
  mongoose = require("mongoose");
  Account = require("../../../../models/account");
  jest.spyOn(Account, "find").mockResolvedValue([]);
  const BannedIP = require("../../../../models/bannedIP");
  jest.spyOn(BannedIP, "deleteMany").mockImplementation((query, callback) => callback(null));
  Game = require("../../../../models/game");
  jest.spyOn(Game, "findOne");
  jest.spyOn(Game.prototype, "save");
  models = require("../../../../routes/socket/models");
  endGame = require("../../../../routes/socket/game/end-game");
  jest.spyOn(endGame, "saveAndDeleteGame");
  ({ socketRoutes } = require("../../../../routes/socket/routes"));
  ({ handleUpdatedRemakeGame } = require("../../../../routes/socket/user-events/remake-game"));
});

const settle = async () => {
  for (let step = 0; step < 12; step++) await Promise.resolve();
};

beforeEach(() => {
  jest.clearAllMocks();
  const sockets = {};
  global.io = {
    on: jest.fn(),
    sockets: {
      sockets,
      connected: sockets,
      adapter: { rooms: {} },
      emit: jest.fn(),
      in: jest.fn().mockReturnValue({ emit: jest.fn() }),
    },
  };
  const connection = new EventEmitter();
  connection.readyState = 0;
  jest.spyOn(mongoose, "connection", "get").mockReturnValue(connection);
  Game.findOne.mockResolvedValue(null);
  Game.prototype.save.mockResolvedValue();
  models.gameCreationDisabled.status = false;
  models.gameListEmitter.state = 0;
  models.gameListEmitter.send = false;
});

afterEach(async () => {
  await settle();
  jest.clearAllTimers();
  for (const uid of Object.keys(models.games)) delete models.games[uid];
  models.userList.length = 0;
  global.io = originalIo;
});

afterAll(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const completedGame = () => {
  const names = Array.from({ length: 5 }, (_, i) => `Player${i}`);
  const game = {
    general: {
      uid: "CompletedTable",
      playerCount: 5,
      minPlayersCount: 10,
      maxPlayersCount: 10,
      excludedPlayerCount: [],
      playerChats: "enabled",
      casualGame: true,
    },
    gameState: { isStarted: true, isTracksFlipped: true, isCompleted: "liberal", timeCompleted: Date.now() - 300000 },
    customGameSettings: { enabled: false },
    publicPlayersState: names.map((userName) => ({ userName, connected: true, cardStatus: {} })),
    remakeData: names.map((userName) => ({ userName, isRemaking: false, remakeTime: 0, timesVoted: 0 })),
    trackState: { enactedPolicies: [] },
    chats: [],
    summarySaved: true,
    private: {
      policies: [],
      unSeatedGameChats: [],
      replayGameChats: [],
      seatedPlayers: names.map((userName, i) => ({
        userName,
        role: { cardName: i < 2 ? "fascist" : "liberal", team: i < 2 ? "fascist" : "liberal" },
        gameChats: [],
      })),
      summary: { publish: () => ({ toObject: () => null }) },
    },
  };
  models.games[game.general.uid] = game;
  return game;
};

it.each([
  "finished",
  "pending",
])("collects a completed remake when its source teardown %s during the remake countdown", async (lookupState) => {
  const source = completedGame();
  let finishLookup;
  if (lookupState === "pending") {
    Game.findOne.mockReturnValueOnce(new Promise((resolve) => (finishLookup = resolve)));
  }
  socketRoutes();
  // Start a remake just before the real 30-second collection tick.
  jest.advanceTimersByTime(29000);
  const socket = { emit: jest.fn() };
  for (const player of source.publicPlayersState) {
    handleUpdatedRemakeGame({ user: player.userName }, source, { remakeStatus: true }, socket);
  }
  expect(source.general.isRemaking).toBe(true);
  jest.advanceTimersByTime(1000);
  await settle();
  expect(endGame.saveAndDeleteGame).toHaveBeenCalledWith(source.general.uid);
  expect(source.isBeingTornDown).toBe(true);
  if (lookupState === "finished") expect(models.games[source.general.uid]).toBeUndefined();
  else expect(models.games[source.general.uid]).toBe(source);

  // The remake closure can still run after its source was collected.
  jest.advanceTimersByTime(8000);
  await settle();
  const remake = models.games[`${source.general.uid}Remake1`];
  expect(remake).toBeDefined();
  expect(remake.isBeingTornDown).toBeFalsy();
  if (finishLookup) {
    finishLookup(null);
    await settle();
    expect(models.games[source.general.uid]).toBeUndefined();
  }

  // Complete the new cohort through the real end-game handler, then collect it too.
  remake.gameState.isStarted = true;
  remake.gameState.isTracksFlipped = true;
  remake.private.seatedPlayers = source.private.seatedPlayers.map((player) => ({ ...player, gameChats: [] }));
  remake.private.policies = [];
  remake.private.summary = source.private.summary;
  endGame.completeGame(remake, "liberal");
  expect(remake.gameState.isCompleted).toBe("liberal");
  remake.gameState.timeCompleted = Date.now() - 300000;
  jest.advanceTimersByTime(30000);
  await settle();
  expect(endGame.saveAndDeleteGame).toHaveBeenCalledWith(remake.general.uid);
  expect(Game.findOne).toHaveBeenCalledWith({ uid: remake.general.uid });
  expect(models.games[remake.general.uid]).toBeUndefined();
});
