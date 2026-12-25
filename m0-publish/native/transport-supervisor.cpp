// SPDX-License-Identifier: GPL-3.0-or-later
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>

#include <cerrno>
#include <cwchar>
#include <string>
#include <vector>

namespace {
constexpr DWORD maxInput = 2 * 1024 * 1024;
constexpr DWORD superviseInterval = 10;
constexpr DWORD cleanupGrace = 1000;
constexpr int supervisorFailure = 125;

class Handle {
public:
    HANDLE value = nullptr;
    Handle() = default;
    explicit Handle(HANDLE handle) : value(handle) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    ~Handle() { close(); }
    void close() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
        value = nullptr;
    }
};

class Attributes {
public:
    LPPROC_THREAD_ATTRIBUTE_LIST value = nullptr;
    ~Attributes() {
        if (value) DeleteProcThreadAttributeList(value);
    }
    bool initialize() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
        if (!size) return false;
        storage.resize(size);
        auto list = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        if (!InitializeProcThreadAttributeList(list, 2, 0, &size)) return false;
        value = list;
        return true;
    }
private:
    std::vector<unsigned char> storage;
};

bool number(const wchar_t* field, DWORD& output) {
    if (*field < L'0' || *field > L'9') return false;
    wchar_t* end = nullptr;
    errno = 0;
    output = wcstoul(field, &end, 10);
    return !errno && !*end;
}

std::wstring quote(const wchar_t* argument) {
    std::wstring result = L"\"";
    unsigned slashes = 0;
    for (; *argument; ++argument) {
        if (*argument == L'\\') {
            ++slashes;
            continue;
        }
        result.append(slashes * (*argument == L'"' ? 2 : 1), L'\\');
        if (*argument == L'"') result += L'\\';
        result += *argument;
        slashes = 0;
    }
    result.append(slashes * 2, L'\\');
    return result + L'"';
}

bool isHexNonce(const std::wstring& nonce) {
    return nonce.size() == 32 && nonce.find_first_not_of(L"0123456789abcdef") == std::wstring::npos;
}

bool isolated() {
    return GetEnvironmentVariableW(L"NODE_TEST_CONTEXT", nullptr, 0) != 0
        || GetEnvironmentVariableW(L"COMPANION_TEST_ISOLATION", nullptr, 0) != 0;
}

bool copyInheritable(HANDLE source, Handle& target) {
    return DuplicateHandle(GetCurrentProcess(), source, GetCurrentProcess(), &target.value,
        0, TRUE, DUPLICATE_SAME_ACCESS) != FALSE;
}

bool cancelled(HANDLE control, HANDLE owner, ULONGLONG deadline) {
    DWORD available = 0;
    return WaitForSingleObject(owner, 0) != WAIT_TIMEOUT
        || GetTickCount64() >= deadline
        || !PeekNamedPipe(control, nullptr, 0, nullptr, &available, nullptr)
        || available != 0;
}

bool readInput(HANDLE control, HANDLE owner, ULONGLONG deadline, std::vector<char>& body) {
    DWORD offset = 0;
    while (offset < body.size()) {
        DWORD available = 0;
        if (WaitForSingleObject(owner, 0) != WAIT_TIMEOUT || GetTickCount64() >= deadline
            || !PeekNamedPipe(control, nullptr, 0, nullptr, &available, nullptr)) return false;
        if (!available) {
            Sleep(superviseInterval);
            continue;
        }
        const DWORD remaining = static_cast<DWORD>(body.size()) - offset;
        DWORD read = 0;
        if (!ReadFile(control, body.data() + offset, available < remaining ? available : remaining,
            &read, nullptr) || !read) return false;
        offset += read;
    }
    return true;
}

struct InputWriter {
    Handle pipe;
    const std::vector<char>& body;
    static DWORD WINAPI run(void* parameter) {
        auto& writer = *static_cast<InputWriter*>(parameter);
        DWORD written = 0;
        const DWORD length = static_cast<DWORD>(writer.body.size());
        const bool ok = !length || (WriteFile(writer.pipe.value, writer.body.data(), length,
            &written, nullptr) && written == length);
        writer.pipe.close();
        return ok ? 0 : 1;
    }
};

bool awaitEmptyJob(HANDLE job) {
    const auto until = GetTickCount64() + cleanupGrace;
    do {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting{};
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation,
            &accounting, sizeof(accounting), nullptr)) return false;
        if (!accounting.ActiveProcesses) return true;
        Sleep(superviseInterval);
    } while (GetTickCount64() < until);
    return false;
}

int report(HANDLE output, const std::wstring& nonce, const char* result, DWORD code) {
    std::string message = "\nCOMPANION_JOB_EMPTY ";
    for (const wchar_t digit : nonce) message += static_cast<char>(digit);
    message += std::string(" ") + result + " " + std::to_string(code) + "\n";
    DWORD written = 0;
    if (!WriteFile(output, message.data(), static_cast<DWORD>(message.size()), &written, nullptr)
        || written != message.size()) return supervisorFailure;
    return 0;
}
}

int wmain(int argc, wchar_t** argv) {
    // Arguments: owner PID, timeout, input bytes, confirmation nonce, executable, child args.
    DWORD ownerPid = 0, timeout = 0, length = 0;
    if (argc < 6 || !number(argv[1], ownerPid) || !ownerPid || !number(argv[2], timeout)
        || !timeout || timeout > 8000 || !number(argv[3], length) || length > maxInput)
        return supervisorFailure;
    const std::wstring nonce = argv[4];
    if (!isHexNonce(nonce)) return supervisorFailure;
    const std::wstring executable = argv[5];
    const auto sep = executable.find_last_of(L"\\/");
    const auto name = sep == std::wstring::npos ? executable : executable.substr(sep + 1);
    // In isolation only the Node synthetic executable can be opened. No shell or PATH lookup.
    if (executable.size() < 4 || executable[1] != L':' || executable[2] != L'\\'
        || (isolated() ? _wcsicmp(name.c_str(), L"node.exe") : _wcsicmp(name.c_str(), L"gh.exe")))
        return supervisorFailure;

    const auto deadline = GetTickCount64() + timeout;
    Handle owner(OpenProcess(SYNCHRONIZE, FALSE, ownerPid));
    if (!owner.value) return supervisorFailure;
    const HANDLE control = GetStdHandle(STD_INPUT_HANDLE);
    const HANDLE diagnostic = GetStdHandle(STD_ERROR_HANDLE);
    std::vector<char> body(length);
    if (!readInput(control, owner.value, deadline, body))
        return report(diagnostic, nonce, "cancelled", 0);

    Handle job(CreateJobObjectW(nullptr, nullptr));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation,
        &limits, sizeof(limits))) return supervisorFailure;

    Handle input, childOut, childErr;
    InputWriter writer{{}, body};
    SECURITY_ATTRIBUTES handles{sizeof(handles), nullptr, TRUE};
    if (!CreatePipe(&input.value, &writer.pipe.value, &handles, 0)
        || !SetHandleInformation(writer.pipe.value, HANDLE_FLAG_INHERIT, 0)
        || !copyInheritable(GetStdHandle(STD_OUTPUT_HANDLE), childOut)
        || !copyInheritable(diagnostic, childErr)) return supervisorFailure;

    HANDLE inherited[] = {input.value, childOut.value, childErr.value};
    Attributes attributes;
    if (!attributes.initialize()
        || !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            inherited, sizeof(inherited), nullptr, nullptr)
        || !UpdateProcThreadAttribute(attributes.value, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            &job.value, sizeof(job.value), nullptr, nullptr)) return supervisorFailure;

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = input.value;
    startup.StartupInfo.hStdOutput = childOut.value;
    startup.StartupInfo.hStdError = childErr.value;
    startup.lpAttributeList = attributes.value;
    PROCESS_INFORMATION process{};
    std::wstring command = quote(argv[5]);
    for (int i = 6; i < argc; ++i) command += L" " + quote(argv[i]);

    if (cancelled(control, owner.value, deadline)) return report(diagnostic, nonce, "cancelled", 0);
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, TRUE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW,
        nullptr, nullptr, &startup.StartupInfo, &process)) return supervisorFailure;
    Handle root(process.hProcess), mainThread(process.hThread);
    input.close();
    childOut.close();
    childErr.close();

    Handle writerThread;
    if (!body.empty()) writerThread.value = CreateThread(nullptr, 0, InputWriter::run, &writer, 0, nullptr);
    else writer.pipe.close();
    bool stopped = (!body.empty() && !writerThread.value) || cancelled(control, owner.value, deadline);
    if (!stopped && ResumeThread(mainThread.value) == static_cast<DWORD>(-1)) stopped = true;
    DWORD exitCode = 0;
    while (!stopped) {
        const DWORD state = WaitForSingleObject(root.value, superviseInterval);
        if (state == WAIT_OBJECT_0) break;
        stopped = state != WAIT_TIMEOUT || cancelled(control, owner.value, deadline);
    }
    if (!stopped && !GetExitCodeProcess(root.value, &exitCode)) stopped = true;

    // The root may already have exited while descendants are still in the job.
    TerminateJobObject(job.value, supervisorFailure);
    if (!awaitEmptyJob(job.value)) ExitProcess(supervisorFailure);
    if (writerThread.value && WaitForSingleObject(writerThread.value, cleanupGrace) != WAIT_OBJECT_0)
        ExitProcess(supervisorFailure);
    return report(diagnostic, nonce, stopped ? "cancelled" : "exit", exitCode);
}
