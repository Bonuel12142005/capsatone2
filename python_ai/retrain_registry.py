"""Durable MySQL-backed registry for candidate retraining jobs."""
import json
from datetime import datetime, timezone
from typing import Any, Optional

from db import get_db_connection


ACTIVE = ('Queued', 'Running', 'Evaluating')
TERMINAL = ('Completed', 'Failed', 'Interrupted')
ALLOWED_TRANSITIONS = {
    'Queued': frozenset(('Running', 'Failed', 'Interrupted')),
    'Running': frozenset(('Evaluating', 'Failed', 'Interrupted')),
    'Evaluating': frozenset(('Completed', 'Failed', 'Interrupted')),
    'Completed': frozenset(),
    'Failed': frozenset(),
    'Interrupted': frozenset(),
}


def transition_allowed(current: str, target: str) -> bool:
    """Return whether a job may advance without resuming or rewriting terminal state."""
    return target in ALLOWED_TRANSITIONS.get(current, frozenset())


def _row(row: Optional[dict[str, Any]]) -> Optional[dict[str, Any]]:
    if not row:
        return None
    result = dict(row)
    if isinstance(result.get('metrics_json'), str):
        try:
            result['metrics'] = json.loads(result.pop('metrics_json'))
        except (TypeError, ValueError):
            result['metrics'] = {}
    else:
        result['metrics'] = result.pop('metrics_json', None) or {}
    return result


def create_job(job_id: str, candidate_dir: str) -> Optional[dict[str, Any]]:
    conn = get_db_connection()
    if not conn:
        return None
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    try:
        cur = conn.cursor(dictionary=True)
        conn.start_transaction()
        cur.execute("SELECT job_id FROM ai_retrain_jobs WHERE status IN (%s,%s,%s) FOR UPDATE", ACTIVE)
        if cur.fetchone():
            conn.rollback()
            return {'busy': True}
        cur.execute("""INSERT INTO ai_retrain_jobs
            (job_id,status,validation,activation,candidate_dir,created_at,updated_at)
            VALUES (%s,'Queued','pending','not_activated',%s,%s,%s)""",
                    (job_id, candidate_dir, now, now))
        conn.commit()
        return {'job_id': job_id, 'status': 'Queued', 'validation': 'pending',
                'activation': 'not_activated', 'candidate_dir': candidate_dir,
                'created_at': now.isoformat(), 'updated_at': now.isoformat()}
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        return None
    finally:
        conn.close()


def get_job(job_id: str) -> Optional[dict[str, Any]]:
    conn = get_db_connection()
    if not conn:
        return None
    try:
        cur = conn.cursor(dictionary=True)
        cur.execute('SELECT * FROM ai_retrain_jobs WHERE job_id = %s', (job_id,))
        return _row(cur.fetchone())
    except Exception:
        return None
    finally:
        conn.close()


def update_job(job_id: str, status: str, **fields: Any) -> bool:
    allowed = {'validation', 'activation', 'started_at', 'completed_at', 'metrics_json', 'diagnostic'}
    conn = get_db_connection()
    if not conn:
        return False
    try:
        cur = conn.cursor(dictionary=True)
        conn.start_transaction()
        cur.execute('SELECT status FROM ai_retrain_jobs WHERE job_id = %s FOR UPDATE', (job_id,))
        row = cur.fetchone()
        if not row or not transition_allowed(row['status'], status):
            conn.rollback()
            return False
        updates = {k: v for k, v in fields.items() if k in allowed}
        updates['status'] = status
        updates['updated_at'] = datetime.now(timezone.utc).replace(tzinfo=None)
        clause = ', '.join(f'`{key}` = %s' for key in updates)
        values = list(updates.values()) + [job_id]
        cur.execute(f'UPDATE ai_retrain_jobs SET {clause} WHERE job_id = %s', values)
        conn.commit()
        return cur.rowcount == 1
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        return False
    finally:
        conn.close()


def mark_stale_interrupted(age_seconds: int = 1800) -> int:
    conn = get_db_connection()
    if not conn:
        return 0
    try:
        cur = conn.cursor()
        cur.execute("""UPDATE ai_retrain_jobs SET status='Interrupted',
            diagnostic='Job was interrupted; automatic resume is disabled.',
            completed_at=UTC_TIMESTAMP(6), updated_at=UTC_TIMESTAMP(6)
            WHERE status IN ('Queued','Running','Evaluating')
            AND updated_at < UTC_TIMESTAMP(6) - INTERVAL %s SECOND""", (age_seconds,))
        conn.commit()
        return cur.rowcount
    except Exception:
        try:
            conn.rollback()
        except Exception:
            pass
        return 0
    finally:
        conn.close()
