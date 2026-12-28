import { useState } from 'react';
import type { MergeRun, Project } from '../lib/types.ts';
import { MergeStage, useLit } from './MergeStage.tsx';
import { Modal } from './Modal.tsx';
import { RunView, runTitle, useRunPolling } from './RunView.tsx';

/** A past (or still running) run of any kind, opened from the history. */
export function RunDialog({ project, run: initial, onClose, onRunUpdate }: { project: Project; run: MergeRun; onClose: () => void; onRunUpdate: () => void }) {
  const [run, setRun] = useState<MergeRun>(initial);
  useRunPolling(project.id, run, setRun, onRunUpdate);
  const lit = useLit(run);
  return (
    <Modal title={runTitle(run)} onClose={onClose} lit={lit} stage={<MergeStage kind={run.kind} sources={run.sources} target={run.targetBranch} run={run} />}>
      <RunView run={run} />
    </Modal>
  );
}
