from app.procs import terminal_running

EXE = r"C:\Program Files\MetaTrader 5\terminal64.exe"


def test_running_terminal_is_found_whatever_the_letter_case():
    import os
    if os.name != "nt":  # normcase only folds case on Windows; compare exact text elsewhere
        assert terminal_running(EXE, lambda: [r"C:\Windows\explorer.exe", EXE]) is True
    else:
        assert terminal_running(EXE, lambda: [EXE.upper()]) is True


def test_closed_terminal_is_reported_closed():
    assert terminal_running(EXE, lambda: [r"C:\Program Files\MetaTrader 5_2\terminal64.exe"]) is False


def test_unknown_when_processes_cannot_be_listed():
    def broken():
        raise OSError("no access")
    assert terminal_running(EXE, broken) is None


def test_unknown_off_windows_without_a_lister():
    import sys
    if sys.platform != "win32":
        assert terminal_running(EXE) is None
