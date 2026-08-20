// Importe la fonction qui crée le serveur HTTP et les types des requêtes/réponses.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
// Importe l'interface qui permet de poser des questions dans le terminal.
import { createInterface, type Interface } from "node:readline/promises";
// Importe la fonction qui crée la table tasks si elle n'existe pas encore.
import { initializeDatabase } from "./database.js";
// Importe le pool de connexions utilisé pour envoyer des requêtes à PostgreSQL.
import pool from "./database.js";

// Utilise PORT si elle existe ; sinon le serveur écoutera sur le port 3000.
const PORT = Number(process.env.PORT) || 3000;
// Refuse un corps JSON dépassant un million de caractères.
const MAX_BODY_SIZE = 1_000_000;
// Liste immuable des priorités acceptées par l'application.
const PRIORITIES = ["low", "medium", "high"] as const;
// Liste immuable des statuts acceptés par l'application.
const STATUSES = ["todo", "in_progress", "done"] as const;

// Crée le type "low" | "medium" | "high" à partir de PRIORITIES.
type Priority = (typeof PRIORITIES)[number];
// Crée le type "todo" | "in_progress" | "done" à partir de STATUSES.
type Status = (typeof STATUSES)[number];

// Décrit les champs qu'une requête de création ou de modification peut contenir.
interface TaskInput {
  // Le titre est optionnel dans une modification, mais obligatoire à la création.
  title?: string;
  // La description est facultative.
  description?: string;
  // La date peut être du texte au format YYYY-MM-DD ou null pour l'effacer.
  due_date?: string | null;
  // La priorité doit correspondre à l'un des trois littéraux du type Priority.
  priority?: Priority;
  // Le statut doit correspondre à l'un des trois littéraux du type Status.
  status?: Status;
}

// Crée le serveur ; la fonction async traite chaque requête HTTP entrante.
const server = createServer(async (req, res) => {
  // Transforme l'URL reçue en objet URL ; / est utilisé si req.url est absent.
  const url = new URL(req.url ?? "/", "http://localhost");
  // Récupère uniquement le chemin, sans paramètres de recherche (?...).
  const { pathname } = url;
  // Extrait l'identifiant lorsque le chemin est de la forme /tasks/123.
  const taskId = getTaskId(pathname, "/tasks/");
  // Extrait l'identifiant lorsque le chemin est de la forme /trash/123 ou /trash/123/restore.
  const trashId = getTaskId(pathname, "/trash/");

  // Intercepte toutes les erreurs produites pendant le traitement de cette requête.
  try {
    // Route d'accueil : décrit brièvement l'API.
    if (req.method === "GET" && pathname === "/") {
      // Envoie une réponse JSON avec un code HTTP 200 (succès).
      sendJson(res, 200, {
        name: "Gestionnaire de tâches API",
        endpoints: ["/tasks", "/trash"],
      });
      return;
    }

    // Route qui liste uniquement les tâches qui ne sont pas dans la corbeille.
    if (req.method === "GET" && pathname === "/tasks") {
      // Exécute une requête SQL et trie les résultats par création décroissante.
      const result = await pool.query(
        "SELECT * FROM tasks WHERE deleted_at IS NULL ORDER BY created_at DESC",
      );
      sendJson(res, 200, result.rows);
      return;
    }

    // Route qui liste les tâches dont deleted_at contient une date de suppression.
    if (req.method === "GET" && pathname === "/trash") {
      // Exécute la requête SQL en triant par suppression décroissante.
      const result = await pool.query(
        "SELECT * FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC",
      );
      sendJson(res, 200, result.rows);
      return;
    }

    // Route qui renvoie une tâche active précise, à partir de son identifiant.
    if (req.method === "GET" && taskId !== null) {
      // $1 est un paramètre SQL : taskId est transmis séparément pour éviter l'injection SQL.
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

    // Route qui crée une nouvelle tâche à partir d'un corps JSON.
    if (req.method === "POST" && pathname === "/tasks") {
      // Lit et convertit le corps HTTP en objet JavaScript.
      const body = await readBody(req);
      // Vérifie que les champs envoyés sont valides et que le titre est présent.
      const error = validateTask(body, true);

      // Si la validation retourne un message, répond immédiatement avec HTTP 400.
      if (error) {
        sendJson(res, 400, { error });
        return;
      }

      // Ajoute la tâche dans PostgreSQL puis récupère la ligne créée avec RETURNING *.
      const result = await pool.query(
        `INSERT INTO tasks (title, description, due_date, priority, status)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        // Les paramètres sont placés dans le même ordre que $1 à $5 dans la requête SQL.
        [
          body.title,
          body.description ?? "",
          body.due_date ?? null,
          body.priority ?? "medium",
          body.status ?? "todo",
        ],
      );
      sendJson(res, 201, result.rows[0]);
      return;
    }

    // Route qui modifie une tâche active avec PUT ou PATCH.
    if ((req.method === "PUT" || req.method === "PATCH") && taskId !== null) {
      // Lit l'objet JSON contenant les champs à modifier.
      const body = await readBody(req);
      // Vérifie les champs, mais ne rend pas title obligatoire pour une modification partielle.
      const error = validateTask(body, false);

      // Arrête l'opération si un champ est invalide.
      if (error) {
        sendJson(res, 400, { error });
        return;
      }

      // Met à jour uniquement les valeurs fournies grâce à COALESCE et au test sur due_date.
      const result = await pool.query(
        `UPDATE tasks
         SET title = COALESCE($1, title),
             description = COALESCE($2, description),
             due_date = CASE WHEN $3::boolean THEN $4::date ELSE due_date END,
             priority = COALESCE($5, priority),
             status = COALESCE($6, status),
             updated_at = NOW()
         WHERE id = $7 AND deleted_at IS NULL
         RETURNING *`,
        // Fournit les valeurs correspondant à $1 jusqu'à $7 dans le SQL ci-dessus.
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

    // Route de suppression douce : la tâche est déplacée vers la corbeille.
    if (req.method === "DELETE" && taskId !== null) {
      // deleted_at reçoit l'heure actuelle au lieu de supprimer la ligne.
      const result = await pool.query(
        `UPDATE tasks
         SET deleted_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NULL
         RETURNING *`,
        [taskId],
      );
      sendJson(
        res,
        result.rowCount === 0 ? 404 : 200,
        result.rowCount === 0 ? { error: "Tâche non trouvée." } : result.rows[0],
      );
      return;
    }

    // Route qui restaure une tâche de la corbeille.
    if (req.method === "POST" && trashId !== null && pathname.endsWith("/restore")) {
      // Efface la date de suppression pour que la tâche redevienne active.
      const result = await pool.query(
        `UPDATE tasks
         SET deleted_at = NULL, updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NOT NULL
         RETURNING *`,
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

    // Route qui supprime définitivement une tâche déjà présente dans la corbeille.
    if (req.method === "DELETE" && trashId !== null) {
      // DELETE retire réellement la ligne de PostgreSQL.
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

    // Aucune condition précédente ne correspond : la route demandée n'existe pas.
    sendJson(res, 404, { error: "Ressource non trouvée." });
  } catch (error) {
    // Affiche l'erreur technique complète dans le terminal du serveur.
    console.error("Erreur API :", error);
    // Les erreurs connues liées aux requêtes possèdent un code HTTP précis.
    if (error instanceof RequestError) {
      sendJson(res, error.status, { error: error.message });
    } else {
      // Toutes les autres erreurs sont masquées au client avec un HTTP 500 générique.
      sendJson(res, 500, { error: "Erreur interne du serveur." });
    }
  }
});

function getTaskId(pathname: string, prefix: string): number | null {
  // L'expression régulière accepte un nombre après le préfixe et /restore en option.
  const match = new RegExp(`^${prefix}(\\d+)(?:/restore)?$`).exec(pathname);
  // Retourne null si le chemin ne correspond pas au format attendu.
  if (!match?.[1]) return null;

  // Convertit le groupe de chiffres capturé en nombre JavaScript.
  const id = Number(match[1]);
  // Accepte seulement les entiers positifs représentables de façon sûre.
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  // Définit le code HTTP et précise que la réponse est du JSON encodé en UTF-8.
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  // Transforme la donnée JavaScript en texte JSON puis termine la réponse HTTP.
  res.end(JSON.stringify(data));
}

async function readBody(req: IncomingMessage): Promise<TaskInput> {
  // Accumule progressivement les morceaux reçus dans le corps de la requête.
  let rawBody = "";

  // for await lit le flux HTTP morceau par morceau, sans bloquer Node.js.
  for await (const chunk of req) {
    // Ajoute le morceau courant au texte déjà reçu.
    rawBody += chunk;
    // Bloque une requête anormalement volumineuse avant de la parser.
    if (rawBody.length > MAX_BODY_SIZE) {
      throw new RequestError(413, "Corps de requête trop volumineux.");
    }
  }

  // Un corps absent est représenté par un objet vide.
  if (!rawBody) return {};

  // unknown force à vérifier le résultat avant de lui faire confiance.
  let parsed: unknown;
  try {
    // Convertit le texte JSON en valeur JavaScript.
    parsed = JSON.parse(rawBody);
  } catch {
    // JSON.parse lance une erreur si la syntaxe JSON est incorrecte.
    throw new RequestError(400, "Le corps de la requête contient un JSON invalide.");
  }
  // Une liste, null, un texte ou un nombre ne peut pas servir de tâche.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RequestError(400, "Le corps de la requête doit être un objet JSON.");
  }

  // Après les contrôles de structure, présente la valeur comme un TaskInput à TypeScript.
  return parsed as TaskInput;
}

// Classe d'erreur personnalisée : elle transporte un statut HTTP avec le message.
class RequestError extends Error {
  constructor(
    // Rend le code HTTP disponible sur l'instance, par exemple error.status.
    public readonly status: number,
    // Texte transmis à la classe Error de JavaScript.
    message: string,
  ) {
    // Appelle le constructeur de la classe parente Error.
    super(message);
  }
}

function validateTask(body: TaskInput, titleRequired: boolean): string | null {
  // Liste les seuls noms de propriétés que l'API accepte dans un objet tâche.
  const allowedFields = ["title", "description", "due_date", "priority", "status"];
  // Cherche le premier nom de propriété qui ne fait pas partie de la liste autorisée.
  const unknownField = Object.keys(body).find((key) => !allowedFields.includes(key));

  // Refuse une propriété qui n'a pas été prévue par l'application.
  if (unknownField) return `Champ non autorisé : ${unknownField}.`;
  // À la création, title doit avoir été envoyé dans le JSON.
  if (titleRequired && !("title" in body)) return "Le titre est obligatoire.";
  // À la modification, au moins une propriété doit être fournie.
  if (!titleRequired && Object.keys(body).length === 0) return "Au moins un champ doit être fourni.";
  // Vérifie que title est du texte et contient autre chose que des espaces.
  if ("title" in body && (typeof body.title !== "string" || !body.title.trim())) {
    return "Le titre doit être une chaîne non vide.";
  }
  // Vérifie que description est bien une chaîne de caractères quand elle est fournie.
  if ("description" in body && typeof body.description !== "string") {
    return "La description doit être une chaîne de caractères.";
  }
  // Autorise null pour effacer une date, sinon demande une date réellement valide.
  if ("due_date" in body && body.due_date !== null && !isDate(body.due_date)) {
    return "La date d'échéance doit être au format YYYY-MM-DD ou null.";
  }
  // Vérifie que priority appartient à PRIORITIES.
  if ("priority" in body && !isOneOf(body.priority, PRIORITIES)) {
    return "La priorité doit être low, medium ou high.";
  }
  // Vérifie que status appartient à STATUSES.
  if ("status" in body && !isOneOf(body.status, STATUSES)) {
    return "Le statut doit être todo, in_progress ou done.";
  }

  // null signifie qu'aucune erreur de validation n'a été trouvée.
  return null;
}

function isDate(value: unknown): value is string {
  // Vérifie d'abord le type et le format strict à quatre chiffres pour l'année.
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;

  // Crée une date UTC à minuit à partir du texte fourni.
  const date = new Date(`${value}T00:00:00Z`);
  // Reconvertit la date pour refuser les dates que JavaScript normaliserait, comme 2026-02-30.
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isOneOf<T extends readonly string[]>(value: unknown, values: T): value is T[number] {
  // Retourne true seulement si value est du texte présent dans le tableau values.
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

async function startMenu(): Promise<void> {
  // Crée une interface de questions/réponses entre le programme et le terminal.
  const menu = createInterface({ input: process.stdin, output: process.stdout });

  // Garantit que l'interface sera fermée, même si une erreur survient.
  try {
    // Réaffiche le menu après chaque action jusqu'au choix 0.
    while (true) {
      // Affiche les actions disponibles dans le terminal.
      console.log(`
=== Gestionnaire de tâches ===
1. Ajouter une tâche
2. Afficher les tâches
3. Modifier une tâche
4. Supprimer une tâche
5. Afficher la corbeille
6. Restaurer une tâche
7. Supprimer définitivement une tâche
0. Quitter`);

      // Attend la saisie, puis enlève les espaces inutiles autour du choix.
      const choice = (await menu.question("\nVotre choix : ")).trim();

      // Exécute le bloc correspondant au choix de l'utilisateur.
      switch (choice) {
        case "1":
          // Lance le formulaire terminal de création.
          await createTaskFromMenu(menu);
          break;
        case "2":
          // Affiche les tâches actives ; false signifie « ne pas afficher la corbeille ».
          await displayTasks(false);
          break;
        case "3":
          // Lance le formulaire terminal de modification.
          await updateTaskFromMenu(menu);
          break;
        case "4":
          // Déplace une tâche active vers la corbeille.
          await deleteTaskFromMenu(menu);
          break;
        case "5":
          // Affiche les tâches supprimées ; true signifie « afficher la corbeille ».
          await displayTasks(true);
          break;
        case "6":
          // Retire une tâche de la corbeille.
          await restoreTaskFromMenu(menu);
          break;
        case "7":
          // Supprime réellement une tâche déjà placée dans la corbeille.
          await permanentlyDeleteTaskFromMenu(menu);
          break;
        case "0":
          // Informe l'utilisateur de la fermeture demandée.
          console.log("Au revoir !");
          // Arrête d'accepter de nouvelles connexions HTTP.
          server.close();
          // Ferme les connexions à PostgreSQL afin que le programme puisse se terminer.
          await pool.end();
          return;
        default:
          // Signale toute valeur qui ne correspond à aucun choix du menu.
          console.log("Choix invalide. Saisissez un nombre entre 0 et 7.");
      }
    }
  } catch (error) {
    // Affiche une erreur technique qui se produirait pendant le menu.
    console.error("Erreur dans le menu :", error);
  } finally {
    // Libère l'accès au clavier et au flux d'affichage du terminal.
    menu.close();
  }
}

async function createTaskFromMenu(menu: Interface): Promise<void> {
  // Demande le titre et supprime ses espaces de début et de fin.
  const title = (await menu.question("Titre : ")).trim();
  // Empêche l'insertion d'une tâche sans titre.
  if (!title) {
    console.log("Le titre est obligatoire.");
    return;
  }

  // Demande la description ; elle peut être vide.
  const description = await menu.question("Description (facultative) : ");
  // Demande une date ; true indique qu'une entrée vide devient null.
  const dueDate = await askDate(menu, "Date d'échéance YYYY-MM-DD (facultative) : ", true);
  // undefined indique que la date saisie était invalide.
  if (dueDate === undefined) return;

  // Demande une priorité et utilise medium si l'utilisateur appuie simplement sur Entrée.
  const priority = await askChoice(menu, "Priorité [medium] : ", PRIORITIES, "medium");
  // Demande un statut et utilise todo si l'utilisateur appuie simplement sur Entrée.
  const status = await askChoice(menu, "Statut [todo] : ", STATUSES, "todo");
  // Insère la tâche saisie dans PostgreSQL et demande à récupérer la ligne créée.
  const result = await pool.query(
    `INSERT INTO tasks (title, description, due_date, priority, status)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING *`,
    [title, description, dueDate, priority, status],
  );

  // Affiche l'identifiant attribué par PostgreSQL à la nouvelle tâche.
  console.log(`Tâche ajoutée avec l'identifiant ${result.rows[0].id}.`);
}

async function displayTasks(showTrash: boolean): Promise<void> {
  // Choisit la requête SQL selon que l'utilisateur demande les tâches actives ou la corbeille.
  const result = await pool.query(
    showTrash
      ? "SELECT * FROM tasks WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC"
      : "SELECT * FROM tasks WHERE deleted_at IS NULL ORDER BY created_at DESC",
  );

  // Évite d'afficher un tableau vide lorsqu'aucune ligne n'est trouvée.
  if (result.rows.length === 0) {
    console.log(showTrash ? "La corbeille est vide." : "Aucune tâche à afficher.");
    return;
  }

  // console.table présente chaque tâche sous forme de ligne et de colonnes dans le terminal.
  console.table(
    // map reformate les noms des propriétés avant l'affichage.
    result.rows.map((task) => ({
      id: task.id,
      titre: task.title,
      description: task.description,
      échéance: task.due_date,
      priorité: task.priority,
      statut: task.status,
      supprimée_le: task.deleted_at,
    })),
  );
}

async function updateTaskFromMenu(menu: Interface): Promise<void> {
  // Demande et vérifie l'identifiant de la tâche à modifier.
  const id = await askTaskId(menu);
  if (id === null) return;

  // Lit un nouveau titre ; Entrée vide signifie que le titre est conservé.
  const title = await menu.question("Nouveau titre (Entrée pour ne pas modifier) : ");
  if (title && !title.trim()) {
    console.log("Le titre ne peut pas être vide.");
    return;
  }

  // Lit une nouvelle description ; Entrée vide signifie que la description est conservée.
  const description = await menu.question("Nouvelle description (Entrée pour ne pas modifier) : ");
  // Lit une date avec la règle spéciale : - efface, Entrée conserve.
  const dueDate = await askDate(
    menu,
    "Nouvelle échéance YYYY-MM-DD (Entrée = conserver, - = effacer) : ",
    false,
  );
  if (dueDate === undefined) return;

  // Lit une priorité facultative ; null signifie qu'elle ne doit pas être modifiée.
  const priority = await askOptionalChoice(menu, "Nouvelle priorité (low, medium, high) : ", PRIORITIES);
  if (priority === undefined) return;
  // Lit un statut facultatif ; null signifie qu'il ne doit pas être modifié.
  const status = await askOptionalChoice(menu, "Nouveau statut (todo, in_progress, done) : ", STATUSES);
  if (status === undefined) return;

  // Met à jour les champs choisis et retourne la ligne modifiée si elle existe.
  const result = await pool.query(
    `UPDATE tasks
     SET title = COALESCE($1, title),
         description = COALESCE($2, description),
         due_date = CASE WHEN $3::boolean THEN $4::date ELSE due_date END,
         priority = COALESCE($5, priority),
         status = COALESCE($6, status),
         updated_at = NOW()
     WHERE id = $7 AND deleted_at IS NULL
     RETURNING *`,
    // null avec COALESCE conserve title, description, priority ou status existants.
    [
      title.trim() || null,
      description || null,
      dueDate !== "keep",
      dueDate === "keep" ? null : dueDate,
      priority,
      status,
      id,
    ],
  );

  // Distingue une tâche absente d'une mise à jour réussie.
  console.log(result.rowCount === 0 ? "Tâche non trouvée." : "Tâche modifiée.");
}

async function deleteTaskFromMenu(menu: Interface): Promise<void> {
  // Demande l'identifiant de la tâche active à placer dans la corbeille.
  const id = await askTaskId(menu);
  if (id === null) return;

  // Enregistre l'heure de suppression sans supprimer la ligne.
  const result = await pool.query(
    "UPDATE tasks SET deleted_at = NOW(), updated_at = NOW() WHERE id = $1 AND deleted_at IS NULL RETURNING id",
    [id],
  );
  // Informe l'utilisateur selon qu'une tâche active a été trouvée ou non.
  console.log(result.rowCount === 0 ? "Tâche non trouvée." : "Tâche placée dans la corbeille.");
}

async function restoreTaskFromMenu(menu: Interface): Promise<void> {
  // Demande l'identifiant d'une tâche qui doit se trouver dans la corbeille.
  const id = await askTaskId(menu);
  if (id === null) return;

  // Met deleted_at à null pour rendre la tâche active à nouveau.
  const result = await pool.query(
    "UPDATE tasks SET deleted_at = NULL, updated_at = NOW() WHERE id = $1 AND deleted_at IS NOT NULL RETURNING id",
    [id],
  );
  // Informe l'utilisateur selon qu'une tâche supprimée a été restaurée ou non.
  console.log(result.rowCount === 0 ? "Tâche supprimée non trouvée." : "Tâche restaurée.");
}

async function permanentlyDeleteTaskFromMenu(menu: Interface): Promise<void> {
  // Demande l'identifiant d'une tâche placée dans la corbeille.
  const id = await askTaskId(menu);
  if (id === null) return;

  // Demande une confirmation explicite et retire les espaces autour de la réponse.
  const confirmation = (await menu.question("Confirmer la suppression définitive ? (oui/non) : ")).trim();
  // toLowerCase permet d'accepter OUI, Oui et oui ; toute autre réponse annule.
  if (confirmation.toLowerCase() !== "oui") {
    console.log("Suppression annulée.");
    return;
  }

  // DELETE enlève définitivement la ligne, mais seulement si deleted_at n'est pas null.
  const result = await pool.query(
    "DELETE FROM tasks WHERE id = $1 AND deleted_at IS NOT NULL RETURNING id",
    [id],
  );
  // Informe l'utilisateur du résultat de la suppression définitive.
  console.log(result.rowCount === 0 ? "Tâche supprimée non trouvée." : "Tâche supprimée définitivement.");
}

async function askTaskId(menu: Interface): Promise<number | null> {
  // Pose la question, enlève les espaces puis convertit la réponse en nombre.
  const value = Number((await menu.question("Identifiant de la tâche : ")).trim());
  // Refuse les textes, décimaux, nombres négatifs, zéro et entiers non sûrs.
  if (!Number.isSafeInteger(value) || value <= 0) {
    console.log("Identifiant invalide.");
    return null;
  }
  // Retourne l'identifiant validé à la fonction qui a posé la question.
  return value;
}

async function askDate(
  menu: Interface,
  prompt: string,
  emptyMeansNull: boolean,
): Promise<string | null | "keep" | undefined> {
  // Lit la date et enlève les espaces autour de la saisie.
  const value = (await menu.question(prompt)).trim();
  // À la création, vide signifie null ; à la modification, vide signifie conserver la valeur.
  if (!value) return emptyMeansNull ? null : "keep";
  // À la modification, le tiret est le raccourci choisi pour effacer la date.
  if (!emptyMeansNull && value === "-") return null;
  // Refuse une date qui ne respecte pas le contrôle de isDate.
  if (!isDate(value)) {
    console.log("Date invalide : utilisez le format YYYY-MM-DD.");
    return undefined;
  }
  // Retourne la date validée au format YYYY-MM-DD.
  return value;
}

async function askChoice<T extends readonly string[]>(
  menu: Interface,
  prompt: string,
  choices: T,
  defaultValue: T[number],
): Promise<T[number]> {
  // Utilise la valeur par défaut lorsque l'utilisateur répond avec une ligne vide.
  const value = (await menu.question(prompt)).trim() || defaultValue;
  // Le garde de type isOneOf vérifie la valeur et permet à TypeScript de connaître son type.
  if (isOneOf(value, choices)) return value;

  // Informe l'utilisateur des valeurs autorisées.
  console.log(`Valeur invalide. Valeurs acceptées : ${choices.join(", ")}.`);
  // Repose la même question jusqu'à obtenir une valeur valide.
  return askChoice(menu, prompt, choices, defaultValue);
}

async function askOptionalChoice<T extends readonly string[]>(
  menu: Interface,
  prompt: string,
  choices: T,
): Promise<T[number] | null | undefined> {
  // Lit la réponse et enlève les espaces autour.
  const value = (await menu.question(prompt)).trim();
  // Une réponse vide signifie que le champ ne doit pas être modifié.
  if (!value) return null;
  // Retourne la valeur lorsqu'elle appartient à la liste autorisée.
  if (isOneOf(value, choices)) return value;

  // Signale la valeur invalide ; undefined permet à l'appelant d'arrêter la modification.
  console.log(`Valeur invalide. Valeurs acceptées : ${choices.join(", ")}.`);
  return undefined;
}

// Initialise PostgreSQL avant d'ouvrir le serveur, car les routes ont besoin de la table tasks.
initializeDatabase()
  // Cette fonction s'exécute uniquement si initializeDatabase a réussi.
  .then(() => {
    // Démarre l'écoute du serveur sur le port configuré.
    server.listen(PORT, () => {
      // Confirme au terminal l'adresse locale à ouvrir dans un navigateur.
      console.log(`Serveur démarré sur http://localhost:${PORT}`);
      // Ne lance le menu que si le programme possède un vrai terminal interactif.
      if (process.stdin.isTTY) {
        // void indique que la promesse est volontairement lancée sans attendre ici.
        void startMenu();
      }
    });
  })
  // Cette fonction s'exécute si la connexion ou la création de table PostgreSQL échoue.
  .catch((error: unknown) => {
    // Affiche le détail technique de l'échec pour faciliter le diagnostic.
    console.error("Impossible d'initialiser PostgreSQL :", error);
    // Demande à Node.js de terminer le processus avec un code indiquant une erreur.
    process.exitCode = 1;
  });
