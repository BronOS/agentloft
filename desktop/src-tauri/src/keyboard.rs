//! Keyboard behaviour the terminal needs from AppKit.
//!
//! macOS shows the press-and-hold accent picker when a letter is held, and the key then never repeats: `j` held in vim
//! moves once. A terminal opts out for itself, as Terminal.app does, by registering `ApplePressAndHoldEnabled = NO`
//! in its own registration domain: nothing is written to disk and no other app is affected. A value the person set
//! explicitly (for this app or for every app) is still read first and wins.

use objc2::runtime::AnyObject;
use objc2_foundation::{NSDictionary, NSNumber, NSString, NSUserDefaults, ns_string};

const PRESS_AND_HOLD: &str = "ApplePressAndHoldEnabled";

/// Registers this process's default for press-and-hold: off. Call before the first window opens.
pub fn opt_out_of_press_and_hold() {
    let defaults = NSUserDefaults::standardUserDefaults();
    let key = NSString::from_str(PRESS_AND_HOLD);
    let off = NSNumber::new_bool(false);
    let registration = NSDictionary::<NSString, AnyObject>::from_slices(&[&*key], &[AsRef::<AnyObject>::as_ref(&*off)]);
    // SAFETY: the dictionary holds an NSString key and an NSNumber value, both property-list types.
    unsafe { defaults.registerDefaults(&registration) };
}

/// Whether AppKit will show the press-and-hold picker in this process. Unset anywhere, AppKit takes it as on.
pub fn press_and_hold_enabled() -> bool {
    let defaults = NSUserDefaults::standardUserDefaults();
    let key = ns_string!("ApplePressAndHoldEnabled");
    // boolForKey reads a number or a string ("YES" from the command line); it is false when the key is unset.
    defaults.objectForKey(key).is_none() || defaults.boolForKey(key)
}

/// The value this process registered, if any (what `opt_out_of_press_and_hold` set, whatever the person's settings).
#[cfg(test)]
fn registered() -> Option<bool> {
    let defaults = NSUserDefaults::standardUserDefaults();
    // SAFETY: NSRegistrationDomain is a static NSString provided by Foundation.
    let domain = defaults.volatileDomainForName(unsafe { objc2_foundation::NSRegistrationDomain });
    let value = domain.objectForKey(&NSString::from_str(PRESS_AND_HOLD))?;
    value.downcast::<NSNumber>().ok().map(|n| n.as_bool())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn press_and_hold_is_registered_off_for_this_process_only() {
        let explicit_before =
            NSUserDefaults::standardUserDefaults().objectForKey(ns_string!("ApplePressAndHoldEnabled"));
        if explicit_before.is_none() {
            assert!(press_and_hold_enabled(), "unset, AppKit's default is on");
        }
        opt_out_of_press_and_hold();
        assert_eq!(registered(), Some(false));
        // Nothing was written: the global domain is as the person left it.
        let global = NSUserDefaults::standardUserDefaults().persistentDomainForName(ns_string!("NSGlobalDomain"));
        let explicit = global.and_then(|d| d.objectForKey(&NSString::from_str(PRESS_AND_HOLD)));
        if explicit.is_none() {
            assert!(!press_and_hold_enabled(), "with no explicit setting, AppKit reads it as off");
        }
    }
}
