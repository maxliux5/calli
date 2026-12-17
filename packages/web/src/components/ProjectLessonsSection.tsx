import { useEffect, useState } from 'react';
import type { Api, ProjectLessonView, ProjectLessonsView } from '../api';
import { t } from '../i18n';
import { IconTrash } from './icons';
import './project-lessons.css';

/**
 * Settings › General › Project lessons. The switch is loaded with the dialog; the lesson list is
 * fetched only when the person expands it, so opening settings stays cheap.
 */
export function ProjectLessonsSection({ api }: { api: Api }) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ProjectLessonsView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [settingsAttempt, setSettingsAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    void api.projectLessonsSettings().then((settings) => {
      if (live) setEnabled(settings.enabled);
    }).catch((err) => {
      if (live) setError(String(err));
    });
    return () => { live = false; };
  }, [api, settingsAttempt]);

  const saveEnabled = (next: boolean) => {
    if (saving || enabled === next) return;
    const before = enabled;
    setEnabled(next);
    setSaving(true);
    setError('');
    void api.saveProjectLessonsSettings(next).then((saved) => setEnabled(saved.enabled)).catch((err) => {
      setEnabled(before);
      setError(String(err));
    }).finally(() => setSaving(false));
  };

  const load = () => {
    if (loading) return;
    setLoading(true);
    setError('');
    void api.projectLessons().then((value) => setView(value)).catch((err) => setError(String(err)))
      .finally(() => setLoading(false));
  };

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next && !view) load();
  };

  const remove = (lesson: ProjectLessonView) => {
    if (deletingId) return;
    setDeletingId(lesson.id);
    setError('');
    void api.deleteProjectLesson(lesson.id, lesson.projectKey).then(() => {
      setView((before) => before ? {
        ...before,
        lessons: before.lessons.filter((item) => item.id !== lesson.id),
        projects: before.projects.map((project) => project.projectKey === lesson.projectKey
          ? { ...project, count: Math.max(0, project.count - 1) }
          : project),
      } : before);
    }).catch((err) => setError(String(err))).finally(() => setDeletingId(null));
  };

  const retry = () => {
    setSettingsAttempt((n) => n + 1);
    if (open) load();
  };

  const groups = new Map<string, { name: string; lessons: ProjectLessonView[] }>();
  for (const lesson of view?.lessons ?? []) {
    const key = lesson.projectKey;
    const group = groups.get(key) ?? { name: lesson.projectName, lessons: [] };
    group.lessons.push(lesson);
    groups.set(key, group);
  }

  return <section className="project-lessons" aria-label={t('projectLessons.title')}>
    <div className="personal-setting-line general-setting-line">
      <span>{t('projectLessons.title')}<small>{t('projectLessons.hint')}</small></span>
      <button type="button" className="personal-switch" role="switch" aria-checked={enabled === true}
        aria-label={t('projectLessons.title')} disabled={enabled === null || saving}
        onClick={() => saveEnabled(!enabled)}><span /></button>
    </div>
    <div className="project-lessons-disclosure">
      <button type="button" className="text-btn" aria-expanded={open} onClick={toggleOpen}>
        {open ? t('projectLessons.hide') : view ? t('projectLessons.showCount', view.lessons.length) : t('projectLessons.show')}
      </button>
    </div>
    {open && <div className="project-lessons-body">
      {loading && <p role="status" className="project-lessons-muted">{t('common.loading')}</p>}
      {!loading && view && view.lessons.length === 0 && <p className="project-lessons-muted">{t('projectLessons.empty')}</p>}
      {!loading && [...groups.entries()].map(([key, group]) => <div className="project-lessons-group" key={key}>
        <h4 className="project-lessons-project">{group.name}</h4>
        <ul className="project-lessons-items">
          {group.lessons.map((lesson) => <li className="project-lessons-item" key={lesson.id}>
            <div className="project-lessons-copy">
              <span className="project-lessons-text">{lesson.text}</span>
              <small>{t('projectLessons.seen', lesson.seen)}</small>
            </div>
            <button type="button" className="icon-btn project-lessons-delete" title={t('projectLessons.deleteLesson')}
              aria-label={t('projectLessons.deleteLesson')} disabled={deletingId === lesson.id}
              onClick={() => remove(lesson)}><IconTrash size={14} /></button>
          </li>)}
        </ul>
      </div>)}
    </div>}
    {error && <p className="panel-error" role="alert">{error} <button type="button" className="ghost" onClick={retry}>{t('common.retry')}</button></p>}
  </section>;
}
