//! A Dive call on this computer, shown in the overlay instead of the desktop viewer.

use crate::machines::MachineDialog;
use crate::viewer::Viewer;
use crate::{ActiveModal, AppState, Screen};
use nako_client_audio::skydive_audio::{Call, Sound};
use nako_client_backend_types::BackendCmd;
use nako_client_contracts::{
    DesktopReply, DesktopRequest as Request, MachineState, SkydiveAnnotations,
    SkydiveNeed, SkydiveNotice, SkydiveQuestion, SkydiveState, SkydiveTask,
};
use rune::{Pixels, Tx};
use std::sync::Arc;

/// What the overlay shows. `None` hides it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Shown {
    pub starting: bool,
    pub muted: bool,
    pub level: f32,
    pub speaking: bool,
    pub step: Option<String>,
    /// What Dive asked Nako, until she answers.
    pub question: Option<SkydiveQuestion>,
    /// Nako's threads for this call, oldest first.
    pub tasks: Vec<SkydiveTask>,
    /// What her threads wait on the owner for.
    pub needs: Vec<SkydiveNeed>,
    /// Dive has the pointer.
    pub driving: bool,
    /// What Dive has drawn on the screen.
    pub drawings: Option<SkydiveAnnotations>,
    pub answer: Option<String>,
    /// Why Dive is waiting or skipped an action.
    pub notice: Option<SkydiveNotice>,
    pub ended: Option<String>,
}

/// How long to wait for this computer to come online and be shared.
const START_SECONDS: f64 = 30.0;

pub type Overlay = Box<dyn Fn(Option<Shown>)>;

#[derive(Default)]
pub struct LocalDive {
    pub overlay: Option<Overlay>,
    run: Option<Run>,
}

#[derive(Default)]
struct Run {
    deadline: f64,
    /// Sharing was off before, so ending the dive turns it off again.
    asked: bool,
    viewer: Option<Viewer>,
    ready: bool,
    /// Needs that already made their sound.
    heard: Vec<SkydiveNeed>,
    /// Answered needs, hidden until then. One the answer never reached comes back.
    answered: Vec<(SkydiveNeed, f64)>,
    /// The next card waits, so this one closes and gives the keyboard back.
    pause: f64,
    ended: Option<(String, f64)>,
}

impl Run {
    /// What still waits on the owner.
    fn needs(&self, now: f64) -> Vec<SkydiveNeed> {
        let status = self.viewer.as_ref().and_then(|v| v.skydive.status.as_ref());
        let needs = status.and_then(|s| s.needs.as_ref()).filter(|_| now >= self.pause);
        let waits = |need: &&SkydiveNeed| !self.answered.iter().any(|(done, until)| done == *need && now < *until);
        needs.into_iter().flatten().filter(waits).cloned().collect()
    }
}

impl LocalDive {
    pub fn active(&self) -> bool {
        self.run.as_ref().is_some_and(|run| run.ended.is_none())
    }

    /// Waiting for this computer to be listed as shared.
    pub fn starting(&self) -> bool {
        self.active() && self.run.as_ref().is_some_and(|run| run.viewer.is_none())
    }

    pub(crate) fn owns(&self, id: &Arc<()>) -> bool {
        self.viewer().is_some_and(|v| Arc::ptr_eq(&v.id, id))
    }

    fn viewer(&self) -> Option<&Viewer> {
        self.run.as_ref()?.viewer.as_ref()
    }

    fn viewer_mut(&mut self) -> Option<&mut Viewer> {
        self.run.as_mut()?.viewer.as_mut()
    }

    fn show(&self, shown: Option<Shown>) {
        if let Some(overlay) = &self.overlay {
            overlay(shown);
        }
    }
}

impl AppState {
    pub fn toggle_local_dive(&mut self, tx: &mut Tx) {
        if self.local_dive.active() {
            self.stop_local_dive("The owner pressed stop");
            return;
        }
        self.local_dive.run = Some(Run {
            deadline: tx.clock() + START_SECONDS,
            ..Run::default()
        });
        self.machines.error = None;
        self.machines.refresh_at = 0.0;
        self.show_local_dive(tx);
        tx.request_poll();
    }

    pub fn stop_local_dive(&mut self, reason: &str) {
        let Some(run) = self.local_dive.run.take() else {
            return;
        };
        self.local_dive.show(None);
        self.release_local_dive(run, reason.to_owned());
    }

    fn release_local_dive(&mut self, mut run: Run, reason: String) {
        if let Some(v) = &run.viewer
            && let (Some(machine), Some(ticket)) = (v.machine.clone(), v.ticket.clone())
        {
            self.send_cmd(BackendCmd::ReportDive { machine, ticket, reason });
        }
        // Closing the viewer ends the call on the server.
        if let Some(cmd) = run.viewer.as_mut().and_then(Viewer::close_request) {
            self.send_cmd(cmd);
        }
        if !run.asked {
            return;
        }
        if matches!(self.modal, ActiveModal::Machine(MachineDialog::Share { .. })) {
            self.close_modal();
        }
        if self.machines.sharing || self.machines.local_busy {
            self.stop_sharing();
        }
    }

    fn end_local_dive(&mut self, reason: String, tx: &mut Tx) {
        self.end_local_dive_with(reason, None, tx);
    }

    /// Ends the dive and leaves the reason on screen for a moment.
    fn end_local_dive_with(&mut self, reason: String, notice: Option<SkydiveNotice>, tx: &mut Tx) {
        let Some(run) = self.local_dive.run.take() else {
            return;
        };
        self.release_local_dive(run, reason.clone());
        let until = tx.clock() + if notice.is_some() { 8.0 } else { 4.0 };
        tx.wake_at(until);
        self.local_dive.show(Some(Shown {
            ended: Some(reason.clone()),
            notice,
            ..Shown::default()
        }));
        self.local_dive.run = Some(Run {
            ended: Some((reason, until)),
            ..Run::default()
        });
    }

    pub fn mute_local_dive(&mut self, tx: &mut Tx) {
        if let Some(v) = self.local_dive.viewer_mut()
            && let Some(call) = &mut v.skydive.call
            && let Err(error) = call.toggle_mute()
        {
            self.end_local_dive(error, tx);
            return;
        }
        self.show_local_dive(tx);
        tx.request_poll();
    }

    pub fn poll_local_dive(&mut self, tx: &mut Tx) {
        let Some(run) = &self.local_dive.run else {
            return;
        };
        if let Some((_, until)) = &run.ended {
            if tx.clock() >= *until {
                self.local_dive.run = None;
                self.local_dive.show(None);
            } else {
                tx.wake_at(*until);
            }
            return;
        }
        if self.screen != Screen::Main {
            self.stop_local_dive("Signed out");
        } else if run.viewer.is_some() {
            self.poll_local_call(tx);
        } else {
            self.start_local_dive(tx);
        }
    }

    fn start_local_dive(&mut self, tx: &mut Tx) {
        if let Some(error) = self.machines.load_error.clone().or(self.machines.error.clone()) {
            self.end_local_dive(error, tx);
            return;
        }
        let deadline = self.local_dive.run.as_ref().unwrap().deadline;
        let choosing = !matches!(self.modal, ActiveModal::None) || self.machines.guiding();
        if tx.clock() >= deadline && !choosing {
            self.end_local_dive("Couldn’t share this computer. Check your connection.".into(), tx);
            return;
        }
        tx.wake_at(deadline.max(tx.clock() + 0.5));
        if self.machines.rows.is_none() || self.machines.local_busy {
            return;
        }
        let row = self.machines.local_id.as_deref().and_then(|id| self.machines.find(id)).cloned();
        let Some(row) = row else {
            self.stop_local_dive("This computer isn’t paired");
            self.open_desktops(tx);
            return;
        };
        let asked = self.local_dive.run.as_ref().is_some_and(|run| run.asked);
        if !self.machines.sharing {
            if !asked {
                if self.can_share(&row.id) {
                    self.local_dive.run.as_mut().unwrap().asked = true;
                    self.begin_sharing(&row.id);
                }
            } else if !choosing {
                // The share dialog was dismissed.
                self.stop_local_dive("Sharing wasn’t approved");
            }
            return;
        }
        if row.state != MachineState::Available {
            return;
        }
        let viewer = Viewer::for_machine(row.name, row.id);
        self.send_cmd(viewer.open_request());
        self.local_dive.run.as_mut().unwrap().viewer = Some(viewer);
        self.show_local_dive(tx);
        // Out of the way of what Dive works on.
        #[cfg(target_os = "macos")]
        nako_local_driver::step_aside();
        tx.minimize();
    }

    fn poll_local_call(&mut self, tx: &mut Tx) {
        if !self.machines.sharing {
            self.end_local_dive("Sharing stopped.".into(), tx);
            return;
        }
        let run = self.local_dive.run.as_mut().unwrap();
        let ready = run.ready;
        let v = run.viewer.as_mut().unwrap();
        let Some(ticket) = v.ticket.clone() else {
            return;
        };
        if v.sending {
            return;
        }
        if tx.clock() < v.status_next {
            tx.wake_at(v.status_next);
            return;
        }
        v.status_next = tx.clock() + if ready { v.skydive.interval() } else { 0.3 };
        tx.wake_at(v.status_next);
        // The call needs a frame first. Until then this only renews the lease.
        let skydive = if ready { v.skydive.next_command(tx.clock()) } else { None };
        if let Some(error) = v.skydive.error.clone() {
            self.end_local_dive(error, tx);
            return;
        }
        v.sending = true;
        let cmd = v.command(Request::Input {
            hidden: ready.then_some(true),
            pointer: None,
            revision: None,
            check_focus: None,
            skydive,
            ticket,
            events: Vec::new(),
        });
        self.send_cmd(cmd);
        self.show_local_dive(tx);
    }

    pub(crate) fn receive_local_dive(&mut self, result: Result<DesktopReply, String>, tx: &mut Tx) {
        let reply = match result {
            Ok(reply) => reply,
            Err(error) => {
                let v = self.local_dive.viewer_mut().unwrap();
                // Nothing here shows the video, so losing it mustn't end a running call.
                if error == "Desktop video disconnected" && v.skydive.call.as_ref().is_some_and(|call| call.started) {
                    v.stream = None;
                    return;
                }
                self.end_local_dive(error, tx);
                return;
            }
        };
        let v = self.local_dive.viewer_mut().unwrap();
        if v.ticket.is_none() {
            v.ticket = Some(reply.ticket.clone());
            if reply.local_dive != Some(true) {
                self.end_local_dive("Dive isn’t set up for this computer.".into(), tx);
                return;
            }
            let (handle, stop) = tokio::sync::oneshot::channel();
            v.stream = Some(handle);
            let cmd = BackendCmd::StreamDesktop {
                name: v.name.clone(),
                machine: v.machine.clone(),
                id: v.id.clone(),
                ticket: reply.ticket,
                stop,
            };
            self.send_cmd(cmd);
        } else {
            v.sending = false;
            let started = v.skydive.call.as_ref().is_some_and(|call| call.started);
            v.skydive.receive(reply.skydive);
            if started && v.skydive.call.is_none() {
                let status = v.skydive.status.as_ref();
                let notice = status.and_then(|s| s.notice.clone());
                let message = status.map(|s| s.message.clone());
                self.end_local_dive_with(
                    message.filter(|m| !m.is_empty()).unwrap_or_else(|| "Dive stopped.".into()),
                    notice,
                    tx,
                );
                return;
            }
            self.sound_local_needs(tx.clock());
            self.show_local_dive(tx);
        }
        tx.request_poll();
    }

    /// Plays a sound once for each new need.
    fn sound_local_needs(&mut self, now: f64) {
        let Some(run) = &mut self.local_dive.run else {
            return;
        };
        let needs = run.needs(now);
        let new = needs.iter().any(|need| !run.heard.contains(need));
        if !needs.is_empty() || now >= run.pause {
            run.heard = needs;
        }
        if new && let Some(call) = run.viewer.as_mut().and_then(|v| v.skydive.call.as_mut()) {
            call.play(Sound::Need);
        }
    }

    fn settle_local_need(&mut self, need: SkydiveNeed, sound: Sound, tx: &mut Tx) {
        let Some(run) = &mut self.local_dive.run else {
            return;
        };
        run.answered.push((need, tx.clock() + 8.0));
        run.pause = tx.clock() + 0.6;
        if let Some(call) = run.viewer.as_mut().and_then(|v| v.skydive.call.as_mut()) {
            call.play(sound);
        }
        self.show_local_dive(tx);
    }

    pub fn answer_local_approval(&mut self, need: SkydiveNeed, approve: bool, tx: &mut Tx) {
        let Some(id) = need.request.clone() else {
            return;
        };
        self.answer_approval(id, if approve { "once" } else { "deny" }.into());
        self.settle_local_need(need, if approve { Sound::Yes } else { Sound::No }, tx);
    }

    pub fn reply_local_need(&mut self, need: SkydiveNeed, text: String, tx: &mut Tx) {
        self.send_cmd(BackendCmd::ReplyToThread { session: need.session.clone(), text });
        self.settle_local_need(need, Sound::Yes, tx);
    }

    /// The first frame means the server can see this computer, so the call can start.
    pub(crate) fn local_dive_ready(&mut self, _: Pixels, tx: &mut Tx) {
        let run = self.local_dive.run.as_mut().unwrap();
        if run.ready {
            return;
        }
        run.ready = true;
        let v = run.viewer.as_mut().unwrap();
        v.status_next = 0.0;
        match Call::open(tx.clock()) {
            Ok(call) => v.skydive.call = Some(call),
            Err(error) => {
                self.end_local_dive(error, tx);
                return;
            }
        }
        self.show_local_dive(tx);
        tx.request_poll();
    }

    fn show_local_dive(&self, tx: &Tx) {
        let now = tx.clock();
        let Some(run) = &self.local_dive.run else {
            return;
        };
        let live = run.viewer.as_ref().and_then(|v| {
            // The mic is only live once the call has answered with audio.
            Some((v, v.skydive.call.as_ref().filter(|call| call.ready)?))
        });
        let Some((v, call)) = live else {
            self.local_dive.show(Some(Shown {
                starting: true,
                ..Shown::default()
            }));
            return;
        };
        let status = v.skydive.status.as_ref();
        let tasks = status.and_then(|s| s.tasks.clone()).unwrap_or_default();
        let step = v.skydive.activity().and_then(|rows| {
            // Nako's threads have their own list.
            let rows: Vec<_> = rows.iter().filter(|row| row.session.is_none()).collect();
            // Finished rows stay for a few seconds, which covers the gap between actions.
            rows.iter()
                .find(|row| matches!(row.state, SkydiveState::Running | SkydiveState::Waiting))
                .or_else(|| rows.first())
                .map(|row| row.label.clone())
        });
        self.local_dive.show(Some(Shown {
            starting: false,
            muted: call.muted,
            level: call.level,
            speaking: call.speaking(now),
            question: status.and_then(|s| s.question.clone()),
            tasks,
            needs: run.needs(now),
            driving: step.is_some() && v.skydive.cursor().is_some(),
            drawings: v.skydive.annotations().cloned(),
            step,
            answer: status
                .and_then(|s| s.message.strip_prefix("Nako: "))
                .map(str::to_owned),
            notice: status.and_then(|s| s.notice.clone()),
            ended: None,
        }));
    }
}
