import { createServer, type IncomingMessage, type ServerResponse } from "node:http";// Importe la fonction qui crée le serveur HTTP et les types des requêtes/réponses.
import { createInterface, type Interface } from "node:readline/promises";// Importe l'interface qui permet de poser des questions dans le terminal.
import { initializeDatabase } from "./database.js";
import pool from "./database.js";

const PORT = Number(process.env.PORT) || 3000;// Utilise PORT si elle existe ; sinon le serveur écoutera sur le port 3000.
const MAX_BODY_SIZE = 1_000_000;
const PRIORITIES = ["faible", "moyen", "eleve"] as const;
const STATUSES = ["a_faire", "en_cour", "terminer"] as const;

type Priority = (typeof PRIORITIES)[number];
type Status = (typeof STATUSES)[number];

interface TaskInput {
  title?: string;
  description?: string;
  due_date?: string | null;
  priority?: Priority;
  status?: Status;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const { pathname } = url;
  const taskId = getTaskId(pathname, "/tasks/");
  const trashId = getTaskId(pathname, "/trash/");

  try {
    if (req.method === "GET" && pathname === "/") {
      sendJson(res, 200, {
        name: "Gestionnaire de tâches API",
        endpoints: ["/tasks", "/trash"],
      });
      return;
    }

    if (req.method === "GET" && pathname === "/tasks") {
      const result = await pool.query(
        "SELECT * FROM tasks WHERE deleted_at IS NULL ORDER BY created_at DESC",
      );
      sendJson(res, 200, result.rows);
      return;
    }

    if (req.method === "GET" && pathname === "/trash") {
      const result = await pool.query(
        "SELECT * FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC",
      );
      sendJson(res, 200, result.rows);
      return;
    }

    if (req.method === "GET" && taskId !== null) {
      const result = await pool.query(
        "SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL",
        [taskId],
      );
      sendJson(
        res,
        result.rowCount === 0 ? 404 : 200,
        result.rowCount === 0 ? { error: "Tâche non trouvée." } : result.rows[0],
      );
      return;
    }

    if (req.method === "POST" && pathname === "/tasks") {
      const body = await readBody(req);
      const error = validateTask(body, true);

      if (error) {
        sendJson(res, 400, { error });
        return;
      }

      const result = await pool.query(
        `INSERT INTO tasks (title, description, due_date, priority, status) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [
          body.title,
          body.description ?? "",
          body.due_date ?? null,
          body.priority ?? "faible",
          body.status ?? "a_faire",
        ],
      );
      sendJson(res, 201, result.rows[0]);
      return;
    }

    if ((req.method === "PUT" || req.method === "PATCH") && taskId !== null) {
      const body = await readBody(req);
      const error = validateTask(body, false);

      if (error) {
        sendJson(res, 400, { error });
        return;
      }

      const result = await pool.query(
        `UPDATE tasks SET title = COALESCE($1, title),
        description = COALESCE($2, description),
        due_date = CASE WHEN $3::boolean THEN $4::date ELSE due_date END,
        priority = COALESCE($5, priority),
        status = COALESCE($6, status),
        updated_at = NOW() WHERE id = $7 AND deleted_at IS NULL RETURNING *`,
        [
          body.title ?? null,
          body.description ?? null,
          "due_date" in body,
          body.due_date ?? null,
          body.priority ?? null,
          body.status ?? null,
          taskId,
        ],
      );
      sendJson(
        res,
        result.rowCount === 0 ? 404 : 200,
        result.rowCount === 0 ? { error: "Tâche non trouvée." } : result.rows[0],
      );
      return;
    }

    if (req.method === "DELETE" && taskId !== null) {
      const result = await pool.query(
        `UPDATE tasks SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING *`,
        [taskId],
      );
      sendJson(
        res,
        result.rowCount === 0 ? 404 : 200,
        result.rowCount === 0 ? { error: "Tâche non trouvée." } : result.rows[0],
      );
      return;
    }

    if (req.method === "POST" && trashId !== null && pathname.endsWith("/restore")) {
      const result = await pool.query(
        `UPDATE tasks SET deleted_at = NULL, updated_at = NOW() WHERE id = $1 AND deleted_at IS NOT NULL RETURNING *`,
        [trashId],
      );
      sendJson(
        res,
        result.rowCount === 0 ? 404 : 200,
        result.rowCount === 0
          ? { error: "Tâche supprimée non trouvée." }
          : result.rows[0],
      );
      return;
    }

    if (req.method === "DELETE" && trashId !== null) {
      const result = await pool.query(
        "DELETE FROM tasks WHERE id = $1 AND deleted_at IS NOT NULL RETURNING *",
        [trashId],
      );
      sendJson(
        res,
        result.rowCount === 0 ? 404 : 200,
        result.rowCount === 0
          ? { error: "Tâche supprimée non trouvée." }
          : { message: "Tâche supprimée définitivement.", task: result.rows[0] },
      );
      return;
    }

    sendJson(res, 404, { error: "Ressource non trouvée." });
  } catch (error) {
    console.error("Erreur API :", error);
    if (error instanceof RequestError) {
      sendJson(res, error.status, { error: error.message });
    } else {
      sendJson(res, 500, { error: "Erreur interne du serveur." });
    }
  }
});


initializeDatabase()
  .then(() => {
    server.listen(PORT, () => {
      console.log(`Serveur démarré sur http://localhost:${PORT}`);
      if (process.stdin.isTTY) {
        void startMenu();
      }
    });
  })
  .catch((error: unknown) => {
    console.error("Impossible d'initialiser PostgreSQL :", error);
    process.exitCode = 1;
  });
