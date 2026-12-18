state dead
{
    state_entry()
    {
        llOwnerSay("Stuck here...");
    }

    on_rez(integer r)
    {
        llResetScript();
    }
}