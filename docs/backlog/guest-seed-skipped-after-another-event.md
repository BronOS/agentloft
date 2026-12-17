# A guest's seed is skipped when another event advanced its sequence

From Step 3.1, found in Step 3.2's Verify (reviewer-vera, round 2). The guest's tab memory is seeded from the snapshot
at `state.sync`, but `seed` is skipped when any event (another tab's `terminal.size`, say) advanced the guest's
sequence between the snapshot and the seed. The next hidden change in a panel then resends a layout the guest already
has, so in that narrow window the guest learns the moment of a change it cannot see. Fix: seed under the emit mutex.
