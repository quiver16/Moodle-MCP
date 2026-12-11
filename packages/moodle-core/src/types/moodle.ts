export interface MoodleErrorPayload {
  exception?: string;
  errorcode?: string;
  message?: string;
  debuginfo?: string;
}

export interface SiteInfo {
  sitename: string;
  username: string;
  firstname: string;
  lastname: string;
  fullname: string;
  userid: number;
  siteurl: string;
  userpictureurl?: string;
  release?: string;
  version?: string;
  functions?: Array<{ name: string; version: string }>;
}

export interface MoodleCourse {
  id: number;
  shortname: string;
  fullname: string;
  displayname?: string;
  idnumber?: string;
  visible?: number;
  summary?: string;
  startdate?: number;
  enddate?: number;
  progress?: number | null;
  completed?: boolean;
  isfavourite?: boolean;
  hidden?: boolean;
}

export interface ModuleContentItem {
  type: string;
  filename: string;
  filepath?: string;
  filesize?: number;
  fileurl?: string;
  timemodified?: number;
  mimetype?: string;
  isexternalfile?: boolean;
}

export interface CourseModule {
  id: number;
  url?: string;
  name: string;
  instance?: number;
  description?: string;
  visible?: number;
  modname: string;
  modplural?: string;
  contents?: ModuleContentItem[];
  completiondata?: {
    state: number;
    timecompleted: number;
  };
}

export interface CourseSection {
  id: number;
  name: string;
  visible?: number;
  summary?: string;
  section?: number;
  modules: CourseModule[];
}

export interface CalendarEvent {
  id: number;
  name: string;
  description?: string;
  modulename?: string;
  instance?: number;
  eventtype?: string;
  timestart: number;
  timeduration?: number;
  timesort?: number;
  url?: string;
  course?: {
    id: number;
    fullname: string;
    shortname: string;
  };
  action?: {
    name: string;
    url: string;
    actionable: boolean;
  };
}

export interface MoodleAttachment {
  filename: string;
  filepath?: string;
  filesize?: number;
  fileurl: string;
  timemodified?: number;
  mimetype?: string;
}

export interface MoodleAssignment {
  id: number;
  cmid: number;
  course: number;
  name: string;
  intro?: string;
  duedate: number;
  allowsubmissionsfromdate?: number;
  cutoffdate?: number;
  grade?: number;
  submissiondrafts?: number;
  requiresubmissionstatement?: number;
  introattachments?: MoodleAttachment[];
  configs?: Array<{
    plugin: string;
    subtype: string;
    name: string;
    value: string;
  }>;
}

export interface SubmissionPlugin {
  type: string;
  name: string;
  fileareas?: Array<{
    area: string;
    files: MoodleAttachment[];
  }>;
  editorfields?: Array<{
    name: string;
    description?: string;
    text: string;
    format: number;
  }>;
}

export interface SubmissionStatusResponse {
  gradingsummary?: Record<string, unknown>;
  lastattempt?: {
    submission?: {
      id: number;
      status: string;
      timemodified: number;
      attemptnumber?: number;
      plugins?: SubmissionPlugin[];
    };
    submissionsenabled?: boolean;
    locked?: boolean;
    graded?: boolean;
    canedit?: boolean;
    cansubmit?: boolean;
    gradingstatus?: string;
  };
  feedback?: {
    grade?: {
      grade: string;
      timemodified: number;
    };
    gradefordisplay?: string;
    gradeddate?: number;
    plugins?: SubmissionPlugin[];
  };
}

export interface GradeItem {
  id: number;
  itemname: string | null;
  itemtype: string;
  itemmodule?: string | null;
  graderaw?: number | null;
  gradeformatted?: string;
  grademin?: number;
  grademax?: number;
  percentageformatted?: string;
  feedback?: string;
  weightformatted?: string;
}

export interface MessageMember {
  id: number;
  fullname: string;
  profileurl?: string;
  isonline?: boolean | null;
}

export interface MoodleConversation {
  id: number;
  name?: string | null;
  type: number;
  membercount: number;
  ismuted?: boolean;
  isfavourite?: boolean;
  isread?: boolean;
  unreadcount?: number | null;
  members: MessageMember[];
  messages: Array<{
    id: number;
    useridfrom: number;
    text: string;
    timecreated: number;
  }>;
}

export interface MoodleForum {
  id: number;
  course: number;
  type: string;
  name: string;
  intro?: string;
  cmid: number;
}

export interface ForumDiscussion {
  id: number;
  name: string;
  discussion: number;
  subject: string;
  message: string;
  userfullname?: string;
  created: number;
  modified: number;
  numreplies?: number;
}

export interface UploadedDraftFile {
  component: string;
  contextid: number;
  userid: number;
  filearea: string;
  filename: string;
  filepath: string;
  itemid: number;
  filesize?: number;
}
