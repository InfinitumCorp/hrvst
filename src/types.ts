export const PLATFORM_FEE_BPS = 1500;
export const CONTRIBUTOR_SHARE_BPS = 10_000 - PLATFORM_FEE_BPS;

export type PlaceClass =
  | "street"
  | "retail"
  | "field"
  | "public_building"
  | "private_residence"
  | "school"
  | "hospital"
  | "military"
  | "home_interior"
  /** App usage a person chose to share; see usage.ts. Not a physical place. */
  | "digital";

/** What an observation is about. Buyers search by it; "other" when the contributor does not say. */
export const CATEGORIES = [
  "hazard",
  "accessibility",
  "maintenance",
  "cleanliness",
  "price",
  "availability",
  "queue",
  "environment",
  "other",
] as const;
export type Category = (typeof CATEGORIES)[number];

/** Optional structure a contributor adds to a capture. It travels to the packet and the listing. */
export interface Details {
  category?: Category;
  /** Up to 5 short labels: letters, digits and hyphens, lower case. */
  tags?: string[];
  /** 1 (minor) to 5 (urgent). */
  severity?: number;
  /** Answers to the category's checklist (see checklists.ts), keyed by field. */
  facts?: Record<string, FactValue>;
}

/** One checklist answer: yes/no, a number, one of the field's options, or a short filtered text. */
export type FactValue = boolean | number | string;

/**
 * An approximate area: a point on a 0.01-degree grid (about 1 km), never the precise spot. Only added
 * when the contributor opts in, and never for a restricted place.
 */
export interface Area {
  lat: number;
  lon: number;
}

export type CaptureStatus = "captured" | "refined" | "excluded" | "deleted";
export type PacketStatus = "draft" | "private" | "listed" | "retired";
export type MissionStatus = "open" | "claimed" | "submitted" | "accepted" | "rejected" | "cancelled";

/**
 * A photo attached to a capture, after its metadata was stripped. The bytes are kept apart from the
 * board; this is what the board shows. digest is the SHA-256 of the stored bytes, so a buyer can check
 * the file they received.
 */
export interface PhotoRef {
  type: "image/jpeg" | "image/png";
  bytes: number;
  width: number;
  height: number;
  digest: string;
  /** What was taken out of the file before it was kept. */
  removed: string[];
  addedAt: string;
}

/** What changed since an earlier observation of the same thing. */
export const FOLLOW_UP_STATUSES = ["same", "better", "worse", "fixed"] as const;
export type FollowUpStatus = (typeof FOLLOW_UP_STATUSES)[number];

/**
 * A later look at something the same person reported before. thread is the first packet in the line,
 * so every follow-up of one fault shares it, and a buyer can ask for the whole history.
 */
export interface FollowUp {
  packetId: string;
  status: FollowUpStatus;
  thread: string;
}

export interface Capture extends Details {
  id: string;
  owner: string;
  note: string;
  placeLabel: string;
  placeClass: PlaceClass;
  mediaKind: "note" | "glasses";
  capturedAt: string;
  rawDigest: string;
  status: CaptureStatus;
  redactions: string[];
  excludedReason?: string;
  area?: Area;
  photo?: PhotoRef;
  followsUp?: FollowUp;
  /** When the person saw it, if they sent it later (to the minute). capturedAt is when HRVST got it. */
  observedAt?: string;
  /** The device's own id for this capture, so a resend after a lost reply does not make a second one. */
  clientRef?: string;
}

export interface Packet extends Details {
  id: string;
  captureId: string;
  owner: string;
  observation: string;
  quality: number;
  permittedUses: string[];
  placeLabel: string;
  status: PacketStatus;
  proof: string;
  previousProof: string | null;
  area?: Area;
  photo?: PhotoRef;
  followsUp?: FollowUp;
  observedAt?: string;
  /** The owner's own reminder to look again; never shown to buyers. */
  remindAt?: string;
  createdAt: string;
  expiresAt: string;
  priceCredits: number;
}

/** A question a buyer attaches to a mission. The contributor answers it when submitting. */
export type QuestionKind = "yesno" | "number" | "choice" | "text";
export interface Question {
  /** q1, q2, ... in the order the buyer gave them. */
  id: string;
  text: string;
  kind: QuestionKind;
  /** For "choice": 2 to 8 options. */
  options?: string[];
  required: boolean;
}
export type Answer = boolean | number | string;

export interface Mission {
  id: string;
  buyer: string;
  title: string;
  brief: string;
  rewardCredits: number;
  placeClass: PlaceClass;
  status: MissionStatus;
  claimer?: string;
  claimedAt?: string;
  /** When the current submission came in. */
  submittedAt?: string;
  /** Set once the buyer was reminded that the current submission is waiting for them. */
  waitingNoticeAt?: string;
  packetId?: string;
  /** After this time an open or claimed (not yet submitted) mission is cancelled and the reward refunded. */
  deadline?: string;
  /** Packets the buyer turned down for this mission. */
  rejectedPackets?: string[];
  createdAt: string;
  /** The reward was moved to the escrow account when the mission was posted. */
  escrowed?: boolean;
  questions?: Question[];
  /** The current submission's answers, by question id. The buyer sees them once they accept. */
  answers?: Record<string, Answer>;
  /** Set when the buyer asked for several observations: this is copy `index` of `size`. */
  batch?: { id: string; index: number; size: number };
  /** Where the buyer wants it seen: an approximate area (about 1 km), public to everyone who sees the mission. */
  area?: Area;
  /** With area: a submission must come from a packet whose area lies within this many km of it. */
  withinKm?: number;
  /** Set when the mission repeats: this is occurrence `index` of `size` in recurrence `id`. */
  series?: { id: string; index: number; size: number };
  /** The poster's own id for the request that posted it (first copy / first occurrence only); a repeat with it is not posted again. Shown only to the buyer. */
  clientRef?: string;
}

/**
 * A mission that comes back every few days ("the queue at this supermarket every Monday, for 8 weeks").
 * Each occurrence is an ordinary mission with its own held reward, posted when it falls due, so the buyer
 * pays only for occurrences that were actually posted and can stop the rest at any time.
 */
export interface Recurrence {
  id: string;
  buyer: string;
  everyDays: number;
  /** How many occurrences in all, the first included. */
  times: number;
  /** How many have been posted so far. */
  posted: number;
  /** When the next occurrence is posted; absent once done or stopped. */
  nextAt?: string;
  status: "active" | "done" | "stopped";
  /** Why it stopped: the buyer stopped it, could not cover the next reward, or erased their account. */
  stoppedReason?: "buyer" | "funds" | "erased";
  /** What every occurrence asks, as checked when the first one was posted. */
  template: {
    title: string;
    brief: string;
    rewardCredits: number;
    placeClass: PlaceClass;
    deadlineDays: number;
    questions?: Question[];
    area?: Area;
    withinKm?: number;
  };
  missionIds: string[];
  createdAt: string;
}

/** What a buyer sees before paying: no owner, no observation. */
export interface Listing {
  id: string;
  placeLabel: string;
  category: Category;
  tags: string[];
  severity?: number;
  area?: Area;
  /** Which checklist fields are filled in. The values come with the licence. */
  facts?: string[];
  /** The packet comes with a photo, delivered with the licence. */
  hasPhoto?: boolean;
  /** The first packet of this line of observations (its own id when it starts one). */
  thread: string;
  /** How many packets the line holds so far, this one included. */
  threadSize: number;
  /** Set on a follow-up: what changed since the packet before. */
  followUp?: FollowUpStatus;
  /** When it was seen, if that differs from when it was sent. */
  observedAt?: string;
  quality: number;
  permittedUses: string[];
  priceCredits: number;
  createdAt: string;
  expiresAt: string;
}

/** What a buyer sees of a mission submission before paying: like a market listing, no observation. */
export interface SubmissionPreview {
  missionId: string;
  placeLabel: string;
  quality: number;
  permittedUses: string[];
  createdAt: string;
  /** Packets this buyer already turned down for the mission. */
  rejectedBefore: number;
  /** How many of the mission's questions the submission answers; the answers come with the licence. */
  answered: number;
  questions: number;
}

/** What a licensee receives: the observation and its proof, without the contributor's identity. */
export interface Delivery {
  grant: Grant;
  packet: Omit<Packet, "owner" | "captureId" | "status" | "priceCredits">;
  /**
   * verified: the chain holds and this proof was recomputed from its capture.
   * linked: the chain holds, but the capture was erased, so only the link can be checked.
   * broken: the chain does not hold.
   */
  check: ProofCheck;
  /** For a licence that came from a mission: its questions and the contributor's answers. */
  questions?: Question[];
  answers?: Record<string, Answer>;
}

export type ProofCheck = "verified" | "linked" | "broken";

/** The result of walking the proof chain from the first packet to the tip. */
export interface ChainReport {
  ok: boolean;
  /** Packets walked. */
  packets: number;
  /** Packets whose proof was recomputed from a capture that still holds its text. */
  sealed: number;
  tip: string | null;
  brokenAt?: string;
  reason?: string;
}

export interface Grant {
  id: string;
  packetId: string;
  licensee: string;
  terms: string;
  priceCredits: number;
  contributorCredits: number;
  platformCredits: number;
  issuedAt: string;
  /** The licensee asked the contributor for a follow-up; cleared once one is listed. */
  followUpAskedAt?: string;
}

export interface CreditEntry {
  id: string;
  account: string;
  delta: number;
  reason: string;
  at: string;
  /** A top-up's payment reference (POST /v1/credits `ref`); the same ref is credited to an account once. */
  ref?: string;
}

export interface ArchitectSignal {
  id: string;
  product: "hrvst";
  type: "fault";
  goal: string;
  packetId: string;
  createdAt: string;
  delivered: boolean;
  architectScoreId?: string;
}

/** Something that happened to one person's packets or missions, for their activity feed. Names nobody else. */
export type ActivityKind =
  | "sold"
  | "packet_expired"
  | "mission_claimed"
  | "mission_released"
  | "mission_submitted"
  | "mission_lapsed"
  | "submission_accepted"
  | "submission_rejected"
  | "claim_cancelled"
  | "cohort_sold"
  | "look_again"
  | "follow_up_asked"
  | "follow_up_listed"
  | "summary_sold"
  | "recurring_posted"
  | "recurring_stopped"
  | "submission_waiting";

export interface Activity {
  id: string;
  /** Whose feed this is in. */
  account: string;
  kind: ActivityKind;
  at: string;
  /** The packet's place or the mission's title, so the line reads on its own. */
  title: string;
  packetId?: string;
  missionId?: string;
  /** Credits this person gained (a sale, an accepted submission) or got back (a lapsed mission). */
  credits?: number;
}

export interface Board {
  activity: Activity[];
  captures: Capture[];
  packets: Packet[];
  missions: Mission[];
  grants: Grant[];
  ledger: CreditEntry[];
  signals: ArchitectSignal[];
  balances: Record<string, number>;
  /** The person's own repeating missions (a service sees all). */
  recurrences?: Recurrence[];
}

/** The answer of GET /v1/books: whether balances, credit lines and escrow agree. */
export interface BooksReport {
  ok: boolean;
  accounts: number;
  /** All Harvest Credits in every account, escrow and platform included. */
  credits: number;
  escrow: number;
  /** What escrow should hold: the rewards of missions still to be decided. */
  held: number;
  problems: string[];
}
